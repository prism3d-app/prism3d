//! Real Observations chunk and Storage publication. The session inventory
//! remains a fixture until #620 wires the owner's durable archive records.
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use chrono::DateTime;
use prism3d_contracts::observations::measurements_v1::{
    Capability, Finite, Observation, Quality, Reading, Resource, Series, TimeRange,
};
use prism3d_contracts::snapshots_v1::{ManagedVersion, Module, ObjectPin};
use prism3d_contracts::storage::objects_v1::{self as objects, Content, ObjectRef, bind_owner};
use prism3d_host::snapshots::{HostImage, Participant};
use prism3d_observations::{
    GraphBinding,
    archive::{Chunk, ChunkKey},
};
use prism3d_snapshots::{Database, Schema};
use prism3d_storage::registry::LocalRegistry;
use sea_query::Query;
use sqlx::{SqlitePool, migrate::Migrator, sqlite::SqliteConnectOptions};
use tokio::sync::Notify;
use uuid::Uuid;

static MIGRATIONS: Migrator = sqlx::migrate!("./tests/installation_snapshots/fixtures");

fn capture() -> (ChunkKey, [Observation; 3]) {
    let at = |s| DateTime::from_timestamp(s, 123_456_789).unwrap();
    let series = Series {
        source: Uuid::from_u128(10).into(),
        generation: Uuid::from_u128(11).into(),
        device: Uuid::from_u128(12).into(),
        channel: Uuid::from_u128(13).into(),
        capability: Capability::Temperature,
    };
    let key = ChunkKey {
        archive: Uuid::from_u128(14),
        ordinal: 0,
        binding: GraphBinding {
            series,
            resource: Resource::Machine(Uuid::from_u128(15).into()),
            revision: Uuid::from_u128(16).into(),
        },
        range: TimeRange::new(at(0), at(600)).unwrap(),
    };
    let available = Reading::Available {
        value: Finite::new(201.25).unwrap(),
        target: Finite::new(210.0),
        quality: Quality::Measured,
    };
    let rows = [(0, available), (2, Reading::Unavailable), (242, available)].map(|(s, reading)| {
        Observation {
            series,
            id: Uuid::from_u128(s + 1).into(),
            observed_at: at(i64::try_from(s).unwrap()),
            reading,
        }
    });
    (key, rows)
}

pub(super) struct Archive {
    pub(super) pin: ObjectPin,
    pub(super) chunk: Chunk,
    pub(super) entered: Notify,
    pub(super) resume: Notify,
    pool: SqlitePool,
}

impl Archive {
    pub(super) fn check(&self, bytes: &[u8]) {
        assert_eq!(bytes, self.chunk.bytes());
        let (key, rows) = capture();
        let content = self.pin.version.reference.content;
        assert_eq!(Chunk::decode(key, content, bytes).unwrap(), rows);
    }

    pub(super) async fn check_live(&self, storage: &LocalRegistry) {
        let version = self.pin.version;
        let (grant, access) = bind_owner(version.owner);
        let range = objects::ByteRange {
            offset: 0,
            length: version.reference.content.bytes,
        };
        let mut reader = storage
            .objects(access)
            .open_range(&grant, version.reference, range)
            .await
            .unwrap();
        let mut bytes = vec![0; self.chunk.bytes().len()];
        let mut read = 0;
        while read < bytes.len() {
            let n = reader.read(&mut bytes[read..]).await.unwrap();
            assert_ne!(n, 0, "truncated live archive");
            read += n;
        }
        assert_eq!(reader.read(&mut [0]).await, Ok(0));
        self.check(&bytes);
    }

    pub(super) async fn publish(storage: &LocalRegistry, root: &Path) -> Self {
        let owner = Uuid::from_u128(3).into();
        let location = storage.register("primary", "Archives").await.unwrap().id;
        let (grant, access) = bind_owner(owner);
        let port = storage.objects(access);
        let (key, rows) = capture();
        let chunk = Chunk::encode(key, &rows).unwrap();
        let request = objects::WriteRequest {
            id: Uuid::from_u128(41).into(),
            location,
            content: chunk.content(),
        };
        port.reserve(&grant, request).await.unwrap();
        port.stage(&grant, request.id, &mut Block(chunk.bytes()))
            .await
            .unwrap();
        port.verify(&grant, request.id).await.unwrap();
        let reference = port.publish(&grant, request.id).await.unwrap();

        let options = SqliteConnectOptions::new()
            .filename(root.join("observations.sqlite"))
            .create_if_missing(true);
        let pool = SqlitePool::connect_with(options).await.unwrap();
        MIGRATIONS.run(&pool).await.unwrap();
        sqlx::query("insert into archives values (?, ?, ?)")
            .bind(Uuid::from(reference.object))
            .bind(i64::try_from(reference.content.bytes).unwrap())
            .bind(reference.content.sha256.to_vec())
            .execute(&pool)
            .await
            .unwrap();
        Self {
            chunk,
            pin: ObjectPin {
                version: ManagedVersion { owner, reference },
                location,
            },
            entered: Notify::new(),
            resume: Notify::new(),
            pool,
        }
    }

    pub(super) fn participant(self: &Arc<Self>, config: HostImage) -> Participant {
        let archive = self.clone();
        let schema = Schema {
            module: Module::Observations,
            tables: &["_sqlx_migrations", "archives"],
            sequences: &[],
            inventory: Some(Box::new(move |mut view| {
                let archive = archive.clone();
                Box::pin(async move {
                    // Queue writes between owner captures, while this view is held.
                    archive.entered.notify_one();
                    archive.resume.notified().await;
                    let query = Query::select()
                        .columns(["object", "size", "digest"])
                        .from("archives")
                        .take();
                    let rows: Vec<(Uuid, i64, Vec<u8>)> = view.all(query).await?;
                    Ok(rows.into_iter().map(reference).collect())
                })
            })),
        };
        Database::sqlite(&self.pool, &MIGRATIONS).participant(config, schema)
    }

    pub(super) async fn unlink(&self, storage: &LocalRegistry) {
        let deleted = sqlx::query("delete from archives")
            .execute(&self.pool)
            .await
            .unwrap();
        assert_eq!(deleted.rows_affected(), 1);
        let (grant, access) = bind_owner(self.pin.version.owner);
        let port = storage.objects(access);
        let reference = self.pin.version.reference;
        let release = objects::ReleaseRequest {
            id: Uuid::from_u128(42).into(),
            reference,
        };
        port.release(&grant, release).await.unwrap();
        let range = objects::ByteRange {
            offset: 0,
            length: reference.content.bytes,
        };
        assert_eq!(
            port.open_range(&grant, reference, range).await.err(),
            Some(objects::StorageError::Missing)
        );
    }
}

fn reference((id, size, digest): (Uuid, i64, Vec<u8>)) -> ObjectRef {
    ObjectRef {
        object: id.into(),
        content: Content {
            bytes: u64::try_from(size).unwrap(),
            sha256: digest.try_into().unwrap(),
        },
    }
}

struct Block<'a>(&'a [u8]);

impl objects::ByteStream for Block<'_> {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> objects::Operation<'a, usize> {
        Box::pin(async move { Ok(self.0.read(buffer).unwrap()) })
    }
}
