use super::*;
use chrono::{TimeDelta, Utc};

const DUE: Uuid = Uuid::from_u128(20);
const LATER: Uuid = Uuid::from_u128(19);
const PENDING: Uuid = Uuid::from_u128(18);
const KEEP: Uuid = Uuid::from_u128(17);

fn deadline() -> DateTime<Utc> {
    DateTime::from_timestamp(250, 123_456_789).unwrap()
}

pub(super) async fn publish_at(
    archives: &Archives<'_>,
    id: Uuid,
    due: Option<DateTime<Utc>>,
) -> Published {
    let selection = scheduled(id, due);
    archives.prepare(&selection).await.unwrap();
    for ordinal in 0..2 {
        archives.stage(&frame(id, ordinal)).await.unwrap();
    }
    archives.finalize(id).await.unwrap()
}

async fn prepare_mixed_schedule(archives: &Archives<'_>) -> Published {
    assert!(matches!(
        archives.prepare(&scheduled(DUE, Some(at(200)))).await,
        Err(ArchiveError::Invalid)
    ));
    let archive = publish_at(archives, DUE, Some(deadline())).await;
    assert!(matches!(
        archives.prepare(&scheduled(DUE, None)).await,
        Err(ArchiveError::Conflict)
    ));
    publish_at(
        archives,
        LATER,
        Some(deadline() + TimeDelta::nanoseconds(1)),
    )
    .await;
    publish_at(archives, KEEP, None).await;
    archives
        .prepare(&scheduled(PENDING, Some(at(201))))
        .await
        .unwrap();
    archives.stage(&frame(PENDING, 0)).await.unwrap();
    archive
}

async fn interrupt(owner: &Observations, objects: &Objects) -> Published {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(objects, &grant);
    let archive = prepare_mixed_schedule(&archives).await;
    let due = deadline();
    assert_eq!(
        archives
            .expire_due(due - TimeDelta::nanoseconds(1))
            .await
            .unwrap(),
        None
    );
    assert_eq!(inventory(owner).await.len(), 6);
    objects.0.lock().unwrap().fault = Some(Fault::LostReplyFor(archive.objects[1]));
    assert!(matches!(
        archives.expire_due(due).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert!(matches!(
        archives.published(DUE).await,
        Err(ArchiveError::Expired)
    ));
    assert_eq!(inventory(owner).await.len(), 4);
    assert_eq!(objects.releases(), requests(&archive));
    archive
}

pub(super) fn requests(archive: &Published) -> Vec<storage::ReleaseRequest> {
    archive
        .objects
        .iter()
        .map(|&reference| storage::ReleaseRequest {
            id: Uuid::from(reference.object).into(),
            reference,
        })
        .collect()
}

async fn retry_release(archives: &Archives<'_>, objects: &Objects, original: Published) {
    objects.0.lock().unwrap().fault = None;
    // A clock correction cannot revoke a committed unlink or prevent its retry.
    assert_eq!(archives.expire_due(at(1)).await.unwrap(), None);
    assert_eq!(archives.retry_release().await.unwrap(), Some(DUE));
    assert_eq!(archives.retry_release().await.unwrap(), None);
    assert_eq!(objects.releases(), requests(&original).repeat(2));
    // No new Storage call after confirmation, even for an explicit retry.
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    archives.expire(DUE).await.unwrap();
    objects.0.lock().unwrap().fault = None;
}

async fn resume(owner: &Observations, objects: &Objects, original: Published) {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(objects, &grant);
    retry_release(&archives, objects, original).await;
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), Some(LATER));
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), None);
    // An overdue unfinished archive is still recoverable, not discarded.
    archives.stage(&frame(PENDING, 1)).await.unwrap();
    archives.finalize(PENDING).await.unwrap();
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), Some(PENDING));
    assert_eq!(
        archives.expire_due(DateTime::<Utc>::MAX_UTC).await.unwrap(),
        None
    );
    assert_eq!(
        inventory(owner).await,
        archives.published(KEEP).await.unwrap().objects
    );
    assert_eq!(objects.0.lock().unwrap().released.len(), 6);
}

#[tokio::test]
async fn sqlite_restarts_between_unlink_and_storage_acknowledgement() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let open = || Observations::sqlite(&path, point().history);
    let objects = Objects::default();
    let original = interrupt(&open().await.unwrap(), &objects).await;
    resume(&open().await.unwrap(), &objects, original).await;
}

#[tokio::test]
async fn postgres_restarts_between_unlink_and_storage_acknowledgement() {
    let root = test_support::postgres().await;
    let open = || Observations::postgres(&root.url, point().history);
    let objects = Objects::default();
    let original = interrupt(&open().await.unwrap(), &objects).await;
    resume(&open().await.unwrap(), &objects, original).await;
}

async fn interrupt_manual(archives: &Archives<'_>, objects: &Objects, id: Uuid) {
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    assert!(matches!(
        archives.expire(id).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
}

async fn failed_retry_rotates(open: impl AsyncFn() -> Observations) {
    let owner = open().await;
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let blocked = Uuid::from_u128(40);
    let healthy = Uuid::from_u128(41);
    let first = publish_at(&archives, blocked, None).await;
    let second = publish_at(&archives, healthy, None).await;
    for id in [blocked, healthy] {
        interrupt_manual(&archives, &objects, id).await;
    }
    objects.0.lock().unwrap().fault = Some(Fault::LostReplyFor(first.objects[0]));
    assert!(matches!(
        archives.retry_release().await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    drop(owner);
    let owner = open().await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    assert_eq!(archives.retry_release().await.unwrap(), Some(healthy));
    assert!(objects.releases().ends_with(&requests(&second)));
    objects.0.lock().unwrap().fault = None;
    assert_eq!(archives.retry_release().await.unwrap(), Some(blocked));
    assert!(objects.releases().ends_with(&requests(&first)));
    assert_eq!(archives.retry_release().await.unwrap(), None);
}

#[tokio::test]
async fn sqlite_retries_other_tombstones_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    failed_retry_rotates(async || Observations::sqlite(&path, point().history).await.unwrap())
        .await;
}

#[tokio::test]
async fn postgres_retries_other_tombstones_after_restart() {
    let root = test_support::postgres().await;
    failed_retry_rotates(async || {
        Observations::postgres(&root.url, point().history)
            .await
            .unwrap()
    })
    .await;
}

async fn independent_budgets(owner: &Observations) {
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let manual = Uuid::from_u128(30);
    let first = Uuid::from_u128(31);
    let second = Uuid::from_u128(32);
    let original = publish_at(&archives, manual, None).await;
    publish_at(&archives, second, Some(deadline())).await;
    publish_at(&archives, first, Some(deadline())).await;
    interrupt_manual(&archives, &objects, manual).await;
    // One slot per queue per tick. Retry failure cannot consume the
    // deadline slot, and a backlog cannot consume the next retry slot.
    objects.0.lock().unwrap().fault = Some(Fault::LostReplyFor(original.objects[0]));
    assert!(matches!(
        archives.retry_release().await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert_eq!(archives.expire_due(deadline()).await.unwrap(), Some(first));
    objects.0.lock().unwrap().fault = None;
    assert_eq!(archives.retry_release().await.unwrap(), Some(manual));
    assert!(objects.releases().ends_with(&requests(&original)));
    assert_eq!(archives.retry_release().await.unwrap(), None);
    assert_eq!(archives.expire_due(deadline()).await.unwrap(), Some(second));
    assert_eq!(archives.expire_due(deadline()).await.unwrap(), None);
    assert_eq!(objects.0.lock().unwrap().released.len(), 6);
}

#[tokio::test]
async fn sqlite_services_retries_while_new_deadlines_remain_due() {
    let root = tempfile::tempdir().unwrap();
    let owner = Observations::sqlite(&root.path().join("owner.db"), point().history)
        .await
        .unwrap();
    independent_budgets(&owner).await;
}

#[tokio::test]
async fn postgres_services_retries_while_new_deadlines_remain_due() {
    let root = test_support::postgres().await;
    let owner = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    independent_budgets(&owner).await;
}

#[tokio::test]
async fn an_early_index_entry_cannot_expire_a_live_archive() {
    let root = test_support::postgres().await;
    let owner = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let id = Uuid::from_u128(20);
    publish_at(&archives, id, Some(deadline())).await;
    sqlx::query("update observation_archives set expires_seconds = 205")
        .execute(&root.pool)
        .await
        .unwrap();
    assert!(matches!(
        archives.expire_due(at(210)).await,
        Err(ArchiveError::Invalid)
    ));
    let expired: bool = sqlx::query_scalar("select expired from observation_archives")
        .fetch_one(&root.pool)
        .await
        .unwrap();
    assert!(!expired);
    assert!(objects.0.lock().unwrap().released.is_empty());
}
