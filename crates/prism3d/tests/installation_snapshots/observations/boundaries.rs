//! Exercise the real custody cut, owner image and Storage pin set. The
//! existing Workshop fixture puts these owners on the opposite engine to Machines.

use super::*;
use crate::{
    Artifact, Client, DatabaseFormat, HandoffAction, InstallationSnapshots, Manifest, Module,
    SnapshotError, Workshop, content, copy, cut_before, retirement,
};
use objects::{StorageError, WriteStatus};
use prism3d_observations::archive::{ArchiveError, Gap, GapReason, Plan, Published};
use prism3d_storage::registry::CapacityEdit;

fn next_point() -> SnapshotKey {
    SnapshotKey {
        id: Uuid::new_v4().into(),
        ..point()
    }
}

async fn release(client: &Client, key: SnapshotKey) {
    let grant = client.grant_for(key, HandoffAction::Release);
    client.port.release(&grant, key).await.unwrap();
}

async fn read_pin(client: &Client, key: SnapshotKey, pin: ObjectPin) -> Vec<u8> {
    let reader = client.open_for(key, Artifact::Object(pin)).await.unwrap();
    let bytes = copy(reader).await;
    assert_eq!(content(&bytes), pin.version.reference.content);
    bytes
}

async fn move_archive(w: &Workshop) -> ObjectPin {
    let (request, destination) = retirement::prepare_transfer(w).await;
    let storage = w.installation.storage();
    w.archive.copy_transfer(storage, request).await.unwrap();
    w.archive.switch_transfer(storage, request).await.unwrap();
    w.archive.check_live(storage).await;
    ObjectPin {
        location: destination,
        ..w.archive.pin
    }
}

#[tokio::test]
async fn independent_workshop_pins_survive_pruning_a_tier_move_and_live_expiry() {
    let mut w = Workshop::with_live_graph().await;
    let client = w.connect();
    let original = w.archive.pin;
    let first = point();
    let second = next_point();
    let moved = next_point();
    let storage = w.installation.storage();
    let (before, ()) = cut_before(&w, &client, first, w.archive.prune(storage)).await;
    assert_eq!(before.objects().collect::<Vec<_>>(), [original]);
    let (pruned, destination) = cut_before(&w, &client, second, move_archive(&w)).await;
    assert_eq!(pruned.objects().collect::<Vec<_>>(), [original]);
    assert_ne!(destination.location, original.location);
    // Keep the pre-pruning pin all the way through restart. Dropping the
    // second pin on the same physical version must not affect either reader.
    release(&client, second).await;
    w.archive.check_live(storage).await;
    w.archive.check(&read_pin(&client, first, original).await);
    let (cold, ()) = cut_before(&w, &client, moved, w.archive.unlink(storage)).await;
    assert_eq!(cold.objects().collect::<Vec<_>>(), [destination]);
    drop(client);

    // Discard the process-side registry and audiences. Only the independent
    // deployment evidence and the same durable catalog, files and images remain.
    w.restart_storage().await;
    let restarted = w.connect();
    assert_eq!(
        restarted
            .open_for(second, Artifact::Object(original))
            .await
            .err(),
        Some(SnapshotError::Released)
    );
    w.archive
        .check(&read_pin(&restarted, first, original).await);
    w.archive
        .check(&read_pin(&restarted, moved, destination).await);
    release(&restarted, first).await;
    assert_eq!(
        restarted
            .open_for(first, Artifact::Object(original))
            .await
            .err(),
        Some(SnapshotError::Released)
    );
    w.archive
        .check(&read_pin(&restarted, moved, destination).await);
    release(&restarted, moved).await;
}

const ID: Uuid = Uuid::from_u128(70);

fn interrupted_pair(location: objects::LocationId) -> (Plan, [Chunk; 2]) {
    let (key, rows) = capture();
    let place = Uuid::from_u128(71).into();
    let chunks = [0_u32, 1].map(|ordinal| {
        let key = ChunkKey {
            archive: ID,
            ordinal,
            binding: GraphBinding {
                resource: Resource::Place(place),
                ..key.binding
            },
            ..key
        };
        let evidence = if ordinal == 0 { &rows[..2] } else { &rows[2..] };
        Chunk::encode(key, evidence).unwrap()
    });
    let plan = Plan {
        session: Session::drying(Uuid::from_u128(72), place),
        outcome: Outcome::Interrupted,
        expires_at: None,
        location,
        frames: chunks.iter().map(Chunk::frame).collect(),
        gaps: vec![Gap {
            over: TimeRange::new(
                rows[2].observed_at + chrono::TimeDelta::seconds(1),
                key.range.end(),
            )
            .unwrap(),
            reason: GapReason::Interrupted,
        }],
    };
    (plan, chunks)
}

async fn refuse_second_frame(
    w: &Workshop,
    archives: &Archives<'_>,
    location: objects::LocationId,
    chunk: &Chunk,
) {
    let (identity, caller) = admin();
    let settings = w.installation.storage().admin(&identity);
    let revision = settings
        .capacity_settings(&caller, location)
        .await
        .unwrap()
        .revision;
    let quota = CapacityEdit::QuotaBytes(Some(retirement::charge(w, location).await));
    let revision = settings
        .edit_capacity(&caller, location, revision, quota)
        .await
        .unwrap();
    assert!(matches!(
        archives.stage(chunk).await,
        Err(ArchiveError::Storage(StorageError::Capacity))
    ));
    settings
        .edit_capacity(&caller, location, revision, CapacityEdit::QuotaBytes(None))
        .await
        .unwrap();
}

async fn interrupt_finalization(
    w: &Workshop,
    plan: &Plan,
    chunks: &[Chunk; 2],
) -> objects::ObjectRef {
    let _writer = w.installation.writer(point().history).await.unwrap();
    let (grant, access) = bind_owner(w.archive.pin.version.owner);
    let port = w.installation.storage().objects(access);
    let archives = w.archive.owner.archives(&port, &grant);
    archives.prepare(plan).await.unwrap();
    archives.stage(&chunks[0]).await.unwrap();
    refuse_second_frame(w, &archives, plan.location, &chunks[1]).await;
    // The first object can be published even though no second reservation
    // exists. This is the exact restart boundary, not a fabricated owner row.
    assert!(matches!(
        archives.finalize(ID).await,
        Err(ArchiveError::Storage(StorageError::Missing))
    ));
    assert!(matches!(
        archives.published(ID).await,
        Err(ArchiveError::Pending)
    ));
    let write = Uuid::new_v5(&ID, &0_u32.to_be_bytes()).into();
    let WriteStatus::Published(first) = port.write_status(&grant, write).await.unwrap() else {
        panic!("expected one published Storage frame")
    };
    assert_eq!(first.content, chunks[0].content());
    assert!(matches!(
        w.archive.owner.authorize_transfer(ID, 0, first).await,
        Err(ArchiveError::Pending)
    ));
    first
}

async fn finish(w: &Workshop, last: &Chunk) -> Published {
    let (grant, access) = bind_owner(w.archive.pin.version.owner);
    let port = w.installation.storage().objects(access);
    let archives = w.archive.owner.archives(&port, &grant);
    archives.stage(last).await.unwrap();
    archives.finalize(ID).await.unwrap()
}

// Inspect only the copied image. Reading the owner's current database here
// would miss a selector that paired an old image with a later inventory.
async fn copied_selection(client: &Client, manifest: &Manifest) -> (Plan, Option<Vec<Uuid>>, bool) {
    let image = *manifest
        .images()
        .iter()
        .find(|i| i.owner.module == Module::Observations)
        .unwrap();
    let reader = client
        .open_for(manifest.header().key, Artifact::Image(image))
        .await
        .unwrap();
    let data = copy(reader).await;
    assert_eq!(content(&data), image.image.content);
    let (plan, objects, expired): (String, Option<String>, bool) = match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let file = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(file.path(), data).await.unwrap();
            let db = sqlx::SqlitePool::connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(file.path())
                    .read_only(true),
            )
            .await
            .unwrap();
            let row = sqlx::query_as(
                "select plan, objects, expired from observation_archives where id = $1",
            )
            .bind(ID)
            .fetch_one(&db)
            .await
            .unwrap();
            db.close().await;
            row
        }
        DatabaseFormat::PostgresExport => {
            let (_, row) = std::str::from_utf8(&data)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<(String, serde_json::Value)>(line).unwrap())
                .find(|(name, row)| {
                    name == "observation_archives" && row["id"] == serde_json::json!(ID)
                })
                .unwrap();
            (
                row["plan"].as_str().unwrap().to_owned(),
                serde_json::from_value(row["objects"].clone()).unwrap(),
                row["expired"].as_bool().unwrap(),
            )
        }
    };
    (
        serde_json::from_str(&plan).unwrap(),
        objects.map(|ids| serde_json::from_str(&ids).unwrap()),
        expired,
    )
}

#[tokio::test]
async fn the_cut_includes_all_or_none_of_a_partly_published_session() {
    let w = Workshop::new().await;
    let client = w.connect();
    let (plan, chunks) = interrupted_pair(w.archive.pin.location);
    let first = interrupt_finalization(&w, &plan, &chunks).await;
    let (pending, linked) = cut_before(&w, &client, point(), finish(&w, &chunks[1])).await;
    assert_eq!(linked.objects[0], first);
    assert_eq!(pending.objects().collect::<Vec<_>>(), [w.archive.pin]);
    assert_eq!(
        copied_selection(&client, &pending).await,
        (plan.clone(), None, false)
    );
    release(&client, point()).await;

    let (grant, access) = bind_owner(w.archive.pin.version.owner);
    let port = w.installation.storage().objects(access);
    let archives = w.archive.owner.archives(&port, &grant);
    let key = next_point();
    let (complete, result) = cut_before(&w, &client, key, archives.expire(ID)).await;
    result.unwrap();
    assert!(matches!(
        archives.published(ID).await,
        Err(ArchiveError::Expired)
    ));
    let ids = linked
        .objects
        .iter()
        .map(|r| Uuid::from(r.object))
        .collect();
    assert_eq!(
        copied_selection(&client, &complete).await,
        (plan, Some(ids), false)
    );
    let pins: Vec<_> = complete.objects().collect();
    assert_eq!(pins.len(), 3);
    assert!(pins.contains(&w.archive.pin));
    for (reference, chunk) in linked.objects.into_iter().zip(chunks) {
        let pin = ObjectPin {
            version: ManagedVersion {
                owner: w.archive.pin.version.owner,
                reference,
            },
            location: w.archive.pin.location,
        };
        assert!(pins.contains(&pin));
        assert_eq!(read_pin(&client, key, pin).await, chunk.bytes());
    }
    release(&client, key).await;
    w.archive.check_live(w.installation.storage()).await;
}
