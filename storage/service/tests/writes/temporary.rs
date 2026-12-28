use super::*;
use prism3d_contracts::storage::temporary_v1::Mount;
use std::{os::unix::fs::DirBuilderExt, sync::Arc};

fn temp_root(fixture: &common::Fixture) -> PathBuf {
    let path = fixture.path(ROOT).with_file_name("temporary");
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    path
}

#[tokio::test]
async fn no_marker_is_written_to_a_shared_or_nonempty_unmarked_directory() {
    use std::os::unix::fs::PermissionsExt;
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let path = temp_root(&fixture);
        let area = registry.temporary(access, location, path.clone(), 4096);
        let history = Uuid::new_v4();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            area.mount(&grant, history, Mount::Resume).await.err(),
            Some(StorageError::WrongRoot.into())
        );
        assert!(path.read_dir().unwrap().next().is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(path.join("foreign"), b"keep").unwrap();
        assert_eq!(
            area.mount(&grant, history, Mount::Resume).await.err(),
            Some(StorageError::WrongRoot.into())
        );
        assert_eq!(fs::read(path.join("foreign")).unwrap(), b"keep");
        assert!(!path.join(".prism3d-storage").exists());
    })
    .await;
}

#[tokio::test]
async fn a_full_temporary_area_never_disables_a_library_write() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let area = registry.temporary(access, location, temp_root(&fixture), 4096);
        let history = Uuid::new_v4();
        let files = area.mount(&grant, history, Mount::Fresh).await.unwrap();
        let saved = files
            .stage(BYTES.len() as u64, None, &mut Slice(BYTES))
            .await
            .unwrap()
            .publish();
        assert_eq!(
            files.stage(1, None, &mut NeverRead).await.err(),
            Some(StorageError::Capacity)
        );
        let (library, catalog) = bind_owner(Uuid::new_v4().into());
        let objects = registry.objects(catalog);
        let intent = request(location, BYTES);
        assert_eq!(
            objects.reserve(&library, intent).await.unwrap(),
            WriteStatus::Reserved
        );
        objects
            .stage(&library, intent.id, &mut Slice(BYTES))
            .await
            .unwrap();
        objects.verify(&library, intent.id).await.unwrap();
        assert_eq!(
            objects.publish(&library, intent.id).await.unwrap().content,
            intent.content
        );
        assert_eq!(files.reconcile(&[]).await.unwrap(), []);
        assert_eq!(candidates(fixture.path(ROOT)).len(), 1);
        assert_eq!(
            files.reconcile(&[saved.object]).await.unwrap(),
            [saved.object]
        );
    })
    .await;
}

#[tokio::test]
async fn a_crash_before_or_after_owner_commit_only_collects_unreferenced_bytes() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let path = temp_root(&fixture);
        let area = registry.temporary(access, location, path.clone(), 8192);
        let history = Uuid::new_v4();
        let files = area.mount(&grant, history, Mount::Fresh).await.unwrap();
        let result = files.stage(3, None, &mut Slice(b"abc")).await.unwrap();
        assert_eq!(
            result.reference().content,
            request(location, b"abc").content
        );
        let saved = result.publish();
        // Crash between Storage publication and the owner commit.
        let orphan = files
            .stage(1, None, &mut Slice(b"x"))
            .await
            .unwrap()
            .publish();
        drop(files);
        // Process loss during staging: a partial file without a link or lock.
        fs::write(
            path.join(format!(".temporary-{}", Uuid::new_v4())),
            b"partial",
        )
        .unwrap();
        let files = area.mount(&grant, history, Mount::Resume).await.unwrap();
        let absent = Uuid::new_v4().into();
        assert_eq!(
            files.reconcile(&[saved.object, absent]).await.unwrap(),
            [absent]
        );
        assert_eq!(candidates(&path).len(), 3);
        assert_eq!(files.reconcile(&[saved.object]).await.unwrap(), []);
        assert_eq!(candidates(&path).len(), 1);
        let mut reader = files.open(saved).await.unwrap();
        let original = reader.path().to_owned();
        // The owner has removed its reference, but the reader is still live.
        files.reconcile(&[]).await.unwrap();
        assert!(original.is_file());
        let mut bytes = [0; 3];
        assert_eq!(reader.read(&mut bytes).await.unwrap(), 3);
        assert_eq!(&bytes, b"abc");
        assert_eq!(reader.read(&mut bytes).await.unwrap(), 0);
        drop(reader);
        drop(files);
        // Crash after unlinking metadata, before physical deletion.
        let files = area.mount(&grant, history, Mount::Resume).await.unwrap();
        files.reconcile(&[]).await.unwrap();
        assert!(!original.exists());
        assert_eq!(
            files.reconcile(&[orphan.object]).await.unwrap(),
            [orphan.object]
        );
    })
    .await;
}

#[tokio::test]
async fn a_stale_cleanup_cannot_delete_a_later_publication() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let path = temp_root(&fixture);
        let area = registry.temporary(access, location, path.clone(), 4096);
        let files = area
            .mount(&grant, Uuid::new_v4(), Mount::Fresh)
            .await
            .unwrap();
        let pending = files.stage(3, None, &mut Slice(b"abc")).await.unwrap();
        let stale = files.reconcile(&[]);
        let saved = pending.publish();
        stale.await.unwrap();
        assert_eq!(candidates(&path).len(), 1);
        assert!(files.open(saved).await.is_ok());
        assert_eq!(
            files.reconcile(&[saved.object, saved.object]).await,
            Err(StorageError::Conflict)
        );
        assert_eq!(
            files.stage(0, None, &mut NeverRead).await.err(),
            Some(StorageError::Capacity)
        );
        assert_eq!(
            files.stage(4097, None, &mut NeverRead).await.err(),
            Some(StorageError::Capacity)
        );
        let unknown = path.join("unrelated");
        fs::write(&unknown, b"not disposable").unwrap();
        assert_eq!(files.reconcile(&[]).await, Err(StorageError::WrongRoot));
        assert!(files.open(saved).await.is_ok());
        assert_eq!(fs::read(unknown).unwrap(), b"not disposable");
    })
    .await;
}

#[tokio::test]
async fn unverified_owner_or_root_cannot_collect_even_an_orphan() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let owner = Uuid::new_v4().into();
        let (grant, access) = bind_owner(owner);
        let path = temp_root(&fixture);
        let area = registry.temporary(access, location, path.clone(), 4096);
        let history = Uuid::new_v4();
        assert_eq!(
            area.mount(&bind_owner(owner).0, history, Mount::Fresh)
                .await
                .err(),
            Some(StorageError::Forbidden.into())
        );
        let files = area.mount(&grant, history, Mount::Fresh).await.unwrap();
        assert_eq!(
            area.mount(&grant, history, Mount::Resume).await.err(),
            Some(StorageError::Conflict.into())
        );
        let saved = files
            .stage(3, None, &mut Slice(b"abc"))
            .await
            .unwrap()
            .publish();
        let file = files.open(saved).await.unwrap().path().to_owned();
        let marker = path.join(".prism3d-storage");
        fs::write(marker, Uuid::new_v4().to_string()).unwrap();
        assert_eq!(files.reconcile(&[]).await, Err(StorageError::WrongRoot));
        assert_eq!(files.open(saved).await.err(), Some(StorageError::WrongRoot));
        drop(files);
        assert_eq!(
            area.mount(&grant, history, Mount::Resume).await.err(),
            Some(StorageError::WrongRoot.into())
        );
        assert_eq!(fs::read(file).unwrap(), b"abc");
        assert!(
            registry
                .open(location)
                .await
                .unwrap()
                .metadata()
                .unwrap()
                .is_dir()
        );
    })
    .await;
}

#[tokio::test]
async fn failed_staging_never_creates_a_readable_result() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Library").await.unwrap().id;
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let path = temp_root(&fixture);
        let area = registry.temporary(access, location, path.clone(), 4096);
        let files = area
            .mount(&grant, Uuid::new_v4(), Mount::Fresh)
            .await
            .unwrap();
        let digest = request(location, b"abc").content.sha256;
        for bytes in [b"ab".as_slice(), b"abcd", b"abd"] {
            assert_eq!(
                files.stage(3, Some(digest), &mut Slice(bytes)).await.err(),
                Some(StorageError::Unverified)
            );
            assert!(candidates(&path).is_empty());
        }
        let uncommitted = files
            .stage(3, Some(digest), &mut Slice(b"abc"))
            .await
            .unwrap();
        files.reconcile(&[]).await.unwrap();
        assert_eq!(candidates(&path).len(), 1);
        drop(uncommitted);
        assert!(candidates(&path).is_empty());
    })
    .await;
}
