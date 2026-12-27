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
    for id in [first, second] {
        archives
            .prepare(&scheduled(id, Some(at(300))))
            .await
            .unwrap();
        for ordinal in 0..2 {
            archives.stage(&frame(id, ordinal)).await.unwrap();
        }
        archives.finalize(id).await.unwrap();
    }
    let linked = archives.published(first).await.unwrap();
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
    assert_eq!(objects.releases().len(), 4);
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
