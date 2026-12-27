use super::*;
use chrono::{TimeDelta, Utc};

fn deadline() -> DateTime<Utc> {
    DateTime::from_timestamp(250, 123_456_789).unwrap()
}

async fn publish_at(archives: &Archives<'_>, id: Uuid, due: Option<DateTime<Utc>>) -> Published {
    let selection = scheduled(id, due);
    archives.prepare(&selection).await.unwrap();
    for ordinal in 0..2 {
        archives.stage(&frame(id, ordinal)).await.unwrap();
    }
    archives.finalize(id).await.unwrap()
}

async fn interrupt(owner: &Observations, objects: &Objects) -> Published {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(objects, &grant);
    let due = deadline();
    let id = Uuid::from_u128(20);
    let later = Uuid::from_u128(19);
    let pending = Uuid::from_u128(18);
    let keep = Uuid::from_u128(17);
    assert!(matches!(
        archives.prepare(&scheduled(id, Some(at(200)))).await,
        Err(ArchiveError::Invalid)
    ));
    let archive = publish_at(&archives, id, Some(due)).await;
    assert!(matches!(
        archives.prepare(&scheduled(id, None)).await,
        Err(ArchiveError::Conflict)
    ));
    publish_at(&archives, later, Some(due + TimeDelta::nanoseconds(1))).await;
    publish_at(&archives, keep, None).await;
    archives
        .prepare(&scheduled(pending, Some(at(201))))
        .await
        .unwrap();
    archives.stage(&frame(pending, 0)).await.unwrap();
    assert_eq!(
        archives
            .expire_due(due - TimeDelta::nanoseconds(1))
            .await
            .unwrap(),
        None
    );
    assert_eq!(inventory(owner).await.len(), 6);
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    assert!(matches!(
        archives.expire_due(due).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert!(matches!(
        archives.published(id).await,
        Err(ArchiveError::Expired)
    ));
    assert_eq!(inventory(owner).await.len(), 4);
    let state = objects.0.lock().unwrap();
    assert_eq!(state.released.len(), 1);
    assert_eq!(state.released.values().next(), Some(&archive.objects[0]));
    archive
}

async fn resume(owner: &Observations, objects: &Objects, original: Published) {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(objects, &grant);
    let id = Uuid::from_u128(20);
    let later = Uuid::from_u128(19);
    let pending = Uuid::from_u128(18);
    let keep = Uuid::from_u128(17);
    objects.0.lock().unwrap().fault = None;
    // A clock correction cannot revoke a committed unlink or prevent its retry.
    assert_eq!(archives.expire_due(at(1)).await.unwrap(), Some(id));
    assert_eq!(archives.expire_due(deadline()).await.unwrap(), None);
    {
        let state = objects.0.lock().unwrap();
        assert_eq!(state.released.len(), 2);
        for reference in original.objects {
            assert!(state.released.values().any(|r| *r == reference));
        }
    }
    // No new Storage call after confirmation, even for an explicit retry.
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    archives.expire(id).await.unwrap();
    objects.0.lock().unwrap().fault = None;
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), Some(later));
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), None);
    // An overdue unfinished archive is still recoverable, not discarded.
    archives.stage(&frame(pending, 1)).await.unwrap();
    archives.finalize(pending).await.unwrap();
    assert_eq!(archives.expire_due(at(251)).await.unwrap(), Some(pending));
    assert_eq!(
        archives.expire_due(DateTime::<Utc>::MAX_UTC).await.unwrap(),
        None
    );
    assert_eq!(
        inventory(owner).await,
        archives.published(keep).await.unwrap().objects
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

#[tokio::test]
async fn an_unconfirmed_manual_release_does_not_block_new_deadlines() {
    let root = tempfile::tempdir().unwrap();
    let owner = Observations::sqlite(&root.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let manual = Uuid::from_u128(30);
    let first = Uuid::from_u128(31);
    let second = Uuid::from_u128(32);
    publish_at(&archives, manual, None).await;
    publish_at(&archives, second, Some(deadline())).await;
    publish_at(&archives, first, Some(deadline())).await;
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    assert!(matches!(
        archives.expire(manual).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    objects.0.lock().unwrap().fault = None;
    for id in [first, second, manual] {
        assert_eq!(archives.expire_due(deadline()).await.unwrap(), Some(id));
    }
    assert_eq!(archives.expire_due(deadline()).await.unwrap(), None);
    assert_eq!(objects.0.lock().unwrap().released.len(), 6);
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
