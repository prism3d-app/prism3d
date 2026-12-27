use super::*;

async fn finalized_only(owner: &mut Observations) {
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let id = Uuid::from_u128(10);
    let archives = owner.archives(&objects, &grant);
    archives.prepare(&plan()).await.unwrap();
    archives.stage(&chunk(0)).await.unwrap();
    archives.stage(&chunk(1)).await.unwrap();
    objects.0.lock().unwrap().fault = Some(Fault::PublishReply);
    assert!(matches!(
        archives.finalize(id).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    let first = objects
        .0
        .lock()
        .unwrap()
        .writes
        .values()
        .find_map(|(_, status)| {
            if let WriteStatus::Published(reference) = status {
                Some(*reference)
            } else {
                None
            }
        })
        .unwrap();
    assert!(matches!(
        owner.authorize_transfer(id, 0, first).await,
        Err(ArchiveError::Pending)
    ));
    objects.0.lock().unwrap().fault = None;
    owner.discard_archive(&objects, &grant, id).await.unwrap();
    assert!(matches!(
        owner.authorize_transfer(id, 0, first).await,
        Err(ArchiveError::Expired)
    ));
}

async fn exact_frame(owner: &Observations) {
    let (objects, linked) = link(owner).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let id = Uuid::from_u128(10);
    let reference = linked.objects[0];
    let mut damaged = reference;
    damaged.content.sha256[0] ^= 1;
    for (archive, ordinal, candidate) in [
        (Uuid::new_v4(), 0, reference),
        (id, 1, reference),
        (id, 2, reference),
        (id, 0, damaged),
        (
            id,
            0,
            ObjectRef {
                object: Uuid::new_v4().into(),
                ..reference
            },
        ),
    ] {
        assert!(matches!(
            owner.authorize_transfer(archive, ordinal, candidate).await,
            Err(ArchiveError::Conflict)
        ));
    }
    let permit = owner.authorize_transfer(id, 0, reference).await.unwrap();
    assert_eq!(permit.reference(), reference);
    assert!(matches!(
        archives.expire(id).await,
        Err(ArchiveError::Conflict)
    ));
    assert!(objects.releases().is_empty());
    assert_eq!(archives.published(id).await.unwrap(), linked);
    drop(permit);
    archives.expire(id).await.unwrap();
    assert!(matches!(
        owner.authorize_transfer(id, 0, reference).await,
        Err(ArchiveError::Expired)
    ));
}

async fn due_during_switch(owner: &Observations) {
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let first = Uuid::from_u128(21);
    let second = Uuid::from_u128(22);
    let linked = expiry::publish_at(&archives, first, Some(at(300))).await;
    let other = expiry::publish_at(&archives, second, Some(at(300))).await;
    let permit = owner
        .authorize_transfer(first, 1, linked.objects[1])
        .await
        .unwrap();
    // No owner transaction may block the unrelated unlink.
    assert_eq!(archives.expire_due(at(300)).await.unwrap(), Some(second));
    assert_eq!(archives.expire_due(at(300)).await.unwrap(), None);
    assert_eq!(archives.published(first).await.unwrap(), linked);
    drop(permit);
    assert_eq!(archives.expire_due(at(300)).await.unwrap(), Some(first));
    let mut expected = expiry::requests(&linked);
    expected.extend(expiry::requests(&other));
    let mut actual = objects.releases();
    for requests in [&mut expected, &mut actual] {
        requests.sort_by_key(|request| Uuid::from(request.id));
    }
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn full_transfer_capacity_still_allows_unrelated_expiry_and_retry() {
    let dir = tempfile::tempdir().unwrap();
    let owner = Observations::sqlite(&dir.path().join("full.db"), point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = owner.archives(&objects, &grant);
    let mut permits = Vec::new();
    for n in 1..=256 {
        let id = Uuid::from_u128(n);
        let linked = expiry::publish_at(&archives, id, Some(at(300))).await;
        permits.push(
            owner
                .authorize_transfer(id, 0, linked.objects[0])
                .await
                .unwrap(),
        );
    }
    let due = Uuid::from_u128(257);
    let linked = expiry::publish_at(&archives, due, Some(at(301))).await;
    assert!(matches!(
        owner.authorize_transfer(due, 0, linked.objects[0]).await,
        Err(ArchiveError::Conflict)
    ));
    objects.0.lock().unwrap().fault = Some(Fault::LostReplyFor(linked.objects[1]));
    assert!(matches!(
        archives.expire_due(at(301)).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    objects.0.lock().unwrap().fault = None;
    assert_eq!(archives.retry_release().await.unwrap(), Some(due));
    assert_eq!(objects.releases(), expiry::requests(&linked).repeat(2));
    assert_eq!(archives.expire_due(at(301)).await.unwrap(), None);
    drop(permits);
    assert_eq!(
        archives.expire_due(at(301)).await.unwrap(),
        Some(Uuid::from_u128(1))
    );
}

#[tokio::test]
async fn sqlite_only_moves_live_frames_and_orders_switch_against_unlink() {
    let dir = tempfile::tempdir().unwrap();
    let open = async |name| {
        Observations::sqlite(&dir.path().join(name), point().history)
            .await
            .unwrap()
    };
    finalized_only(&mut open("partial.db").await).await;
    exact_frame(&open("linked.db").await).await;
    due_during_switch(&open("due.db").await).await;
}

#[tokio::test]
async fn postgres_only_moves_live_frames_and_orders_switch_against_unlink() {
    let partial = test_support::postgres().await;
    let linked = test_support::postgres().await;
    let due = test_support::postgres().await;
    let open = async |url: &str| Observations::postgres(url, point().history).await.unwrap();
    finalized_only(&mut open(&partial.url).await).await;
    exact_frame(&open(&linked.url).await).await;
    due_during_switch(&open(&due.url).await).await;
}
