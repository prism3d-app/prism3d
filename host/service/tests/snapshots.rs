#![cfg(any(target_os = "linux", target_os = "macos"))]

#[path = "snapshots/capture_failures.rs"]
mod capture_failures;
#[path = "snapshots/fixture.rs"]
mod fixture;
#[path = "snapshots/hosted_sign_in.rs"]
mod hosted_sign_in;
#[path = "snapshots/initialization.rs"]
mod initialization;
#[path = "snapshots/pairing.rs"]
mod pairing;

use fixture::*;
use prism3d_contracts::snapshots_v1::*;
use sha2::{Digest, Sha256};
use uuid::Uuid;

async fn read(mut reader: Box<dyn SnapshotBytes>) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.unwrap();
        if n == 0 {
            return bytes;
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
}

fn host_image(manifest: &Manifest) -> OwnerImage {
    *manifest
        .images()
        .iter()
        .find(|i| i.owner.module == Module::Host)
        .unwrap()
}

fn ready(status: Status) -> Box<Manifest> {
    let Status::Ready(manifest) = status else {
        panic!("expected ready, got {status:?}")
    };
    manifest
}

#[tokio::test]
async fn a_lost_reply_reopens_the_original_build_and_verified_host_image_not_current_rows() {
    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let client = fixture.connect();
    let original = ready(client.request().await.unwrap());
    let image = host_image(&original);
    assert_eq!(original.version(), 1);
    assert_eq!(original.header().key, fixture.key);
    assert_eq!(original.images().len(), 4);
    assert_eq!(original.objects().len(), 0);
    assert_eq!(original.requirements().len(), 2);
    assert!(
        original
            .requirements()
            .any(|r| r == ExternalRequirement::Key(id(10).into()))
    );
    assert!(
        original
            .requirements()
            .any(|r| r == ExternalRequirement::Data(id(11).into()))
    );
    assert_eq!(image.image.schema_version, SchemaVersion(11));
    let stale = client.grant(HandoffAction::Status);
    drop(client);
    fixture.set_profile_version(2).await;
    let mut registration = fixture.registration();
    registration.release.build = ReleaseBuild([99; 32]);
    registration.peers.reverse();
    let restarted = fixture.bind(registration).unwrap();
    assert_eq!(
        restarted.port.status(&stale, fixture.key).await,
        Err(SnapshotError::Forbidden)
    );
    assert_eq!(ready(restarted.request().await.unwrap()), original);
    let bytes = read(restarted.open(Artifact::Image(image)).await.unwrap()).await;
    assert_eq!(bytes.len() as u64, image.image.content.bytes);
    assert_eq!(
        Sha256::digest(&bytes).as_slice(),
        image.image.content.sha256
    );
    fixture
        .assert_original_profile(&bytes, image.image.format)
        .await;
}

#[tokio::test]
async fn host_images_keep_saved_stores_after_archival() {
    use prism3d_host::HostPool;
    use serde_json::{Value, json};

    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let insert = "insert into saved_stores (id, name, name_key, homepage, archived)
                  values ($1, 'Archive Fixture', 'archivefixture', 'https://shop.invalid/', true)";
    match &fixture.db.pool {
        HostPool::Sqlite(pool) => sqlx::query(insert)
            .bind(id(12))
            .execute(pool)
            .await
            .unwrap()
            .rows_affected(),
        HostPool::Postgres(pool) => sqlx::query(insert)
            .bind(id(12))
            .execute(pool)
            .await
            .unwrap()
            .rows_affected(),
    };

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let data = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let copy = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(copy.path(), data).await.unwrap();
            let copy = rusqlite::Connection::open(copy.path()).unwrap();
            let row: (Vec<u8>, String, String, bool) = copy
                .query_row(
                    "select id, name, homepage, archived from saved_stores",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap();
            assert_eq!(
                row,
                (
                    id(12).as_bytes().to_vec(),
                    "Archive Fixture".into(),
                    "https://shop.invalid/".into(),
                    true
                )
            );
        }
        DatabaseFormat::PostgresExport => {
            let (_, row) = std::str::from_utf8(&data)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<(String, Value)>(line).unwrap())
                .find(|(table, _)| table == "saved_stores")
                .unwrap();
            assert_eq!(
                row,
                json!({
                    "id": id(12), "name": "Archive Fixture", "name_key": "archivefixture",
                    "homepage": "https://shop.invalid/", "homepage_host": null, "archived": true,
                })
            );
        }
    }
}

#[tokio::test]
async fn workshop_images_keep_the_session_schema_but_exclude_live_browser_proof() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use chrono::Utc;
    use prism3d_identity::{browser_sessions, cookie::Way};

    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let db = &fixture.db.pool;
    let now = Utc::now();
    let mut tx = db.begin().await.unwrap();
    let issued = browser_sessions::issue(
        &mut tx,
        browser_sessions::Proof {
            installation_id: id(1),
            profile_id: id(42),
            access_version: 1,
            way: Way::Passkey(id(2)),
            direct_proof_at: Some(now),
        },
        browser_sessions::Mode::Personal,
        now,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let secret = URL_SAFE_NO_PAD.decode(issued.secret.to_cookie()).unwrap();
    let digest = Sha256::digest(secret);

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let data = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let copy = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(copy.path(), &data).await.unwrap();
            let copy = rusqlite::Connection::open(copy.path()).unwrap();
            let count: i64 = copy
                .query_row("select count(*) from browser_sessions", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0);
            assert!(
                !data
                    .windows(digest.len())
                    .any(|bytes| bytes == digest.as_slice())
            );
        }
        DatabaseFormat::PostgresExport => {
            let text = std::str::from_utf8(&data).unwrap();
            assert!(text.lines().all(|line| {
                let (table, _): (String, serde_json::Value) = serde_json::from_str(line).unwrap();
                table != "browser_sessions"
            }));
        }
    }
    assert!(
        browser_sessions::current(db.into(), id(1), &issued.secret, now)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn a_writer_cannot_cross_the_cut_and_a_pin_outlives_ordinary_owner_release() {
    let fixture = Fixture::new().await;
    let reference = fixture.publish().await;
    fixture.set_profile_version(1).await;
    let client = fixture.connect();
    fixture.pause();
    let request = client.request();
    tokio::pin!(request);
    tokio::select! {
        result = &mut request => panic!("capture did not pause: {result:?}"),
        () = fixture.entered() => (),
    }
    assert_eq!(client.status().await, Ok(Status::Capturing));
    let writer = fixture.writers.read();
    tokio::pin!(writer);
    assert!(futures_util::poll!(&mut writer).is_pending());
    let write = async {
        let _writer = writer.await;
        fixture.set_profile_version(2).await;
        fixture.unlink(reference).await;
    };
    fixture.resume();
    let (result, ()) = tokio::join!(request, write);
    let original = ready(result.unwrap());
    let pin = original.objects().next().unwrap();
    assert_eq!(pin.version.reference, reference);
    assert_eq!(pin.version.owner, id(3).into());
    let observations = *original
        .images()
        .iter()
        .find(|i| i.owner.module == Module::Observations)
        .unwrap();
    let archive = read(client.open(Artifact::Image(observations)).await.unwrap()).await;
    let mut copy = rusqlite::Connection::open_in_memory().unwrap();
    copy.deserialize_read_exact("main", archive.as_slice(), archive.len(), true)
        .unwrap();
    let inventory: (String, i64, Vec<u8>) = copy
        .query_row("select object, size, digest from archives", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap();
    assert_eq!(
        inventory,
        (
            Uuid::from(reference.object).to_string(),
            i64::try_from(DATA.len()).unwrap(),
            Sha256::digest(DATA).to_vec()
        )
    );
    let image = host_image(&original);
    let bytes = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    fixture
        .assert_original_profile(&bytes, image.image.format)
        .await;
    let artifact = Artifact::Object(pin);
    let reader = client.open(artifact).await.unwrap();
    client.release().await.unwrap();
    client.release().await.unwrap();
    assert_eq!(read(reader).await, DATA);
    assert_eq!(
        client.open(artifact).await.err(),
        Some(SnapshotError::Released)
    );
    assert_eq!(client.request().await, Ok(Status::Released));
}

#[tokio::test]
async fn authority_binds_each_action_and_descriptor_and_can_be_revoked_mid_copy() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    let key = fixture.key;
    let status = client.grant(HandoffAction::Status);
    assert_eq!(
        client.port.request(&status, key).await,
        Err(SnapshotError::Forbidden)
    );
    assert_eq!(client.status().await, Err(SnapshotError::Missing));
    let manifest = ready(client.request().await.unwrap());
    let mut image = host_image(&manifest);
    let artifact = Artifact::Image(image);
    let exact = client.grant(HandoffAction::Open(artifact));
    image.image.content.bytes += 1;
    let altered = Artifact::Image(image);
    assert_eq!(
        client.port.open(&exact, key, altered).await.err(),
        Some(SnapshotError::Forbidden)
    );
    assert_eq!(
        client.open(altered).await.err(),
        Some(SnapshotError::Missing)
    );
    assert_eq!(
        client.port.release(&status, key).await,
        Err(SnapshotError::Forbidden)
    );
    let mut reader = client.open(artifact).await.unwrap();
    assert_eq!(reader.read(&mut []).await, Err(SnapshotError::Conflict));
    assert_eq!(reader.read(&mut [0; 1]).await, Ok(1));
    fixture.revoke();
    assert_eq!(
        reader.read(&mut [0; 1]).await,
        Err(SnapshotError::Forbidden)
    );
    assert_eq!(client.status().await, Err(SnapshotError::Forbidden));
    assert_eq!(client.release().await, Err(SnapshotError::Forbidden));
}

#[tokio::test]
async fn an_interrupted_capture_is_not_filled_from_a_newer_cut() {
    let fixture = Fixture::new().await;
    fixture.pause();
    let client = fixture.connect();
    tokio::select! {
        result = client.request() => panic!("capture did not pause: {result:?}"),
        () = fixture.entered() => (),
    }
    drop(client);
    fixture.resume();
    let client = fixture.connect();
    let failure = Status::Failed(CaptureFailure::Interrupted);
    assert_eq!(client.request().await, Ok(failure.clone()));
    assert_eq!(client.status().await, Ok(failure));
    client.release().await.unwrap();
    assert_eq!(client.status().await, Ok(Status::Released));
}

#[tokio::test]
async fn lost_cleanup_reply_leaves_a_fence_and_an_admitted_reader_keeps_its_bytes() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    let manifest = ready(client.request().await.unwrap());
    let image = host_image(&manifest);
    let artifact = Artifact::Image(image);
    let reader = client.open(artifact).await.unwrap();
    fixture.fault(Fault::Release);
    assert_eq!(client.release().await, Err(SnapshotError::Uncertain));
    drop(client);
    let restarted = fixture.connect();
    assert_eq!(restarted.status().await, Ok(Status::Releasing));
    assert_eq!(
        restarted.open(artifact).await.err(),
        Some(SnapshotError::Released)
    );
    fixture.fault(Fault::None);
    restarted.release().await.unwrap();
    assert_eq!(restarted.request().await, Ok(Status::Released));
    assert_eq!(
        Sha256::digest(read(reader).await).as_slice(),
        image.image.content.sha256
    );
}

#[tokio::test]
async fn missing_duplicate_and_failed_owners_never_produce_a_partial_manifest() {
    let fixture = Fixture::new().await;
    let mut missing = fixture.registration();
    missing
        .peers
        .retain(|p| p.owner.module != Module::Observations);
    assert_eq!(fixture.bind(missing).err(), Some(SnapshotError::Conflict));
    let mut duplicate = fixture.registration();
    duplicate.peers[0].owner.namespace = id(1).into();
    assert_eq!(fixture.bind(duplicate).err(), Some(SnapshotError::Conflict));
    for (fault, reason) in [
        (
            Fault::Unavailable,
            CaptureFailure::OwnerUnavailable(id(3).into()),
        ),
        (
            Fault::Export,
            CaptureFailure::OwnerExportFailed(id(3).into()),
        ),
        (
            Fault::WrongOwner,
            CaptureFailure::Incomplete(ManifestError::UnexpectedOwner),
        ),
        (
            Fault::WrongKey,
            CaptureFailure::Incomplete(ManifestError::WrongPoint),
        ),
        (
            Fault::MissingBytes,
            CaptureFailure::Storage(
                prism3d_contracts::storage::objects_v1::StorageError::Unverified,
            ),
        ),
    ] {
        fixture.fault(fault);
        let mut client = fixture.connect();
        client.key.id = Uuid::new_v4().into();
        assert_eq!(client.request().await, Ok(Status::Failed(reason)));
        fixture.fault(Fault::None);
        assert_eq!(client.request().await, Ok(Status::Failed(reason)));
        client.release().await.unwrap();
    }
}

#[tokio::test]
async fn damaged_host_image_blocks_the_whole_handoff_without_exporting_a_replacement() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    let manifest = ready(client.request().await.unwrap());
    let other = *manifest
        .images()
        .iter()
        .find(|i| i.owner.module == Module::Storage)
        .unwrap();
    fixture.corrupt_image();
    assert_eq!(client.status().await, Err(SnapshotError::Unverified));
    assert_eq!(
        client.open(Artifact::Image(other)).await.err(),
        Some(SnapshotError::Unverified)
    );
    assert_eq!(client.request().await, Err(SnapshotError::Unverified));
    client.release().await.unwrap();
}

#[tokio::test]
async fn restored_history_is_not_authority_even_with_matching_ids() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    let manifest = ready(client.request().await.unwrap());
    let mut reader = client
        .open(Artifact::Image(host_image(&manifest)))
        .await
        .unwrap();
    fixture.diverge();
    assert_eq!(client.request().await, Err(SnapshotError::Diverged));
    assert_eq!(client.release().await, Err(SnapshotError::Diverged));
    assert_eq!(reader.read(&mut [0; 1]).await, Err(SnapshotError::Diverged));
}

#[tokio::test]
async fn a_rolled_back_pin_set_is_not_recreated_from_live_bytes() {
    let fixture = Fixture::new().await;
    fixture.publish().await;
    let client = fixture.connect();
    let manifest = ready(client.request().await.unwrap());
    sqlx::query("delete from storage_snapshot_pins")
        .execute(&fixture.storage)
        .await
        .unwrap();
    assert_eq!(client.status().await, Err(SnapshotError::Uncertain));
    assert_eq!(
        client
            .open(Artifact::Image(host_image(&manifest)))
            .await
            .err(),
        Some(SnapshotError::Uncertain)
    );
    assert_eq!(client.request().await, Err(SnapshotError::Uncertain));
}

#[tokio::test]
async fn an_older_host_cannot_reuse_an_accepted_key_when_the_journal_is_missing() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    ready(client.request().await.unwrap());
    fixture.erase_journal().await;
    assert_eq!(client.request().await, Err(SnapshotError::Uncertain));
    assert_eq!(client.release().await, Err(SnapshotError::Missing));
}

#[tokio::test]
async fn a_reassigned_namespace_cannot_take_over_the_original_snapshot() {
    let fixture = Fixture::new().await;
    let original = fixture.connect();
    ready(original.request().await.unwrap());
    drop(original);
    let mut replaced = fixture.registration();
    replaced.peers[1].owner.namespace = id(12).into();
    let restarted = fixture.bind(replaced).unwrap();
    assert_eq!(restarted.status().await, Err(SnapshotError::Conflict));
    assert_eq!(restarted.release().await, Err(SnapshotError::Conflict));
}

#[tokio::test]
async fn invalid_history_fails_the_host_image_and_cannot_be_retried_as_a_fresh_cut() {
    let fixture = Fixture::new().await;
    fixture.damage_schema().await;
    let client = fixture.connect();
    let expected = Status::Failed(CaptureFailure::OwnerExportFailed(id(1).into()));
    assert_eq!(client.request().await, Ok(expected.clone()));
    assert_eq!(client.status().await, Ok(expected));
    client.release().await.unwrap();
}

#[tokio::test]
async fn a_missing_storage_release_record_is_not_success() {
    let fixture = Fixture::new().await;
    let client = fixture.connect();
    ready(client.request().await.unwrap());
    sqlx::query("delete from storage_snapshot_sets")
        .execute(&fixture.storage)
        .await
        .unwrap();
    assert_eq!(client.release().await, Err(SnapshotError::Missing));
    assert_eq!(client.status().await, Ok(Status::Releasing));
    assert_eq!(client.release().await, Err(SnapshotError::Missing));
}

#[tokio::test]
async fn losing_private_storage_blocks_reads_and_release_until_access_is_safe_again() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new().await;
    let registration = fixture.registration();
    let root = registration.host.directory.clone();
    let client = fixture.bind(registration).unwrap();
    ready(client.request().await.unwrap());
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o750)).unwrap();
    assert_eq!(client.status().await, Err(SnapshotError::Unverified));
    assert_eq!(client.release().await, Err(SnapshotError::Uncertain));
    assert_eq!(client.status().await, Ok(Status::Releasing));
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    client.release().await.unwrap();
    assert_eq!(client.status().await, Ok(Status::Released));
}
