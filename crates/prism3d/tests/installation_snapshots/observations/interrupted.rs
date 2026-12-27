//! Interrupt real Storage after it has claimed a write and consumed a prefix.

use super::*;
use objects::{ByteStream, Operation, StorageError, WriteRequest, WriteStatus};
use prism3d_observations::archive::ArchiveError;
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};

struct Prefix<'a> {
    data: Option<&'a [u8]>,
    reached: &'a Notify,
}

impl ByteStream for Prefix<'_> {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            if let Some(data) = self.data.take() {
                buffer[..data.len()].copy_from_slice(data);
                return Ok(data.len());
            }
            self.reached.notify_one();
            std::future::pending().await
        })
    }
}

async fn registry(root: &Path) -> LocalRegistry {
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(root.join("registry.db"))
            .create_if_missing(true),
    )
    .await
    .unwrap();
    LocalRegistry::sqlite(pool, [("local".into(), root.join("objects"))].into())
        .await
        .unwrap()
}

async fn interrupt(root: &Path, chunk: &Chunk) -> WriteRequest {
    let registry = registry(root).await;
    let location = registry.register("local", "Archives").await.unwrap().id;
    let owner = Observations::sqlite(&root.join("owner.db"), point().history)
        .await
        .unwrap();
    let (grant, access) = bind_owner(Uuid::from_u128(3).into());
    let port = registry.objects(access);
    let (_, rows) = capture();
    let plan = Plan {
        session: Session::print(RecordedPrint {
            print: Uuid::from_u128(17).into(),
            target: MachineBinding {
                machine: Uuid::from_u128(15).into(),
                revision: Uuid::from_u128(18).into(),
            },
            threshold: RecordingThreshold::Acceptance,
            recorded_at: rows[0].observed_at,
        }),
        outcome: Outcome::Interrupted,
        location,
        frames: vec![chunk.frame()],
        gaps: vec![],
    };
    owner.archives(&port, &grant).prepare(&plan).await.unwrap();
    let request = WriteRequest {
        id: Uuid::new_v5(&Uuid::from_u128(14), &0_u32.to_be_bytes()).into(),
        location,
        content: chunk.content(),
    };
    assert_eq!(
        port.reserve(&grant, request).await,
        Ok(WriteStatus::Reserved)
    );
    let reached = Notify::new();
    let mut prefix = Prefix {
        data: Some(&chunk.bytes()[..12]),
        reached: &reached,
    };
    tokio::select! {
        () = reached.notified() => (),
        result = port.stage(&grant, request.id, &mut prefix) => panic!("unexpected {result:?}"),
    }
    request
}

#[tokio::test]
async fn restarted_archive_fences_the_interrupted_write_before_resuming() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    tokio::fs::create_dir(root.join("objects")).await.unwrap();
    let (key, rows) = capture();
    let chunk = Chunk::encode(key, &rows).unwrap();
    let original = interrupt(&root, &chunk).await;

    let registry = registry(&root).await;
    let (grant, access) = bind_owner(Uuid::from_u128(3).into());
    let port = registry.objects(access);
    let path = root.join("owner.db");
    let mut db = Observations::sqlite(&path, point().history).await.unwrap();
    assert!(matches!(
        db.archives(&port, &grant).stage(&chunk).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert_eq!(
        port.write_status(&grant, original.id).await,
        Err(StorageError::Uncertain)
    );
    db.recover_archive_stage(&port, &grant, &chunk)
        .await
        .unwrap();
    assert_eq!(
        port.reserve(&grant, original).await,
        Ok(WriteStatus::Abandoned)
    );
    drop(db);

    let db = Observations::sqlite(&path, point().history).await.unwrap();
    let archives = db.archives(&port, &grant);
    let published = archives.finalize(key.archive).await.unwrap();
    assert_eq!(published.plan.frames, [chunk.frame()]);
    assert_eq!(archives.read(key.archive, key.ordinal).await.unwrap(), rows);
    assert_eq!(
        port.publish(&grant, original.id).await,
        Err(StorageError::Conflict)
    );
}
