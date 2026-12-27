//! One disposable Filament installation. Only the external deployment
//! evidence and UTC clock are stand-ins.

use std::collections::HashSet;
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};

use filament_service::Database as Filament;
use printer_service::database::Engine;
use prism3d::custody::{
    Action, Evidence, Generation, Inspection, Installation, Owners, Reconciliation, Witness,
    archives::{ArchiveOwner, ArchiveRelease},
};
use prism3d_contracts::observations::measurements_v1::{
    Capability, Observation, Reading, Resource, Series, TimeRange,
};
use prism3d_contracts::snapshots_v1::{
    HandoffAction, HandoffScope, History, Module, Product, RegisteredOwner, Release, ReleaseBuild,
    ScopeIssuer, SnapshotError, SnapshotId, SnapshotKey, Timeline, bind_scope,
};
use prism3d_contracts::storage::objects_v1::{
    ByteRange, LocationId, ObjectRef, StorageError, bind_owner,
};
use prism3d_host::snapshots::HostImage;
use prism3d_observations::{
    GraphBinding,
    archive::{ArchiveError, Chunk, ChunkKey, Outcome, Plan, Session},
};
use prism3d_storage::registry::LocalRegistry;
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use tempfile::TempDir;
use test_support::{HostDatabase, Postgres, postgres};
use tokio::sync::{OwnedRwLockReadGuard, RwLock};
use uuid::Uuid;

use crate::{at, common::machines::selected_engine};

pub const NAMESPACE: Uuid = Uuid::from_u128(41);

pub fn history() -> History {
    History {
        installation: Uuid::from_u128(1).into(),
        timeline: Uuid::from_u128(2).into(),
    }
}

pub struct Supervisor {
    pub evidence: Arc<RwLock<Evidence>>,
    accepted: Mutex<HashSet<SnapshotId>>,
}

impl Supervisor {
    fn new(lineage: Uuid) -> Self {
        let timeline = Some(history().timeline);
        let generations = [
            (Module::Host, Uuid::from_u128(10)),
            (Module::Storage, Uuid::from_u128(20)),
            (Module::Filament, Uuid::from_u128(30)),
            (Module::Observations, NAMESPACE),
        ]
        .map(|(module, namespace)| Generation {
            owner: RegisteredOwner {
                module,
                namespace: namespace.into(),
            },
            expected: namespace,
            mounted: namespace,
        })
        .to_vec();
        let proof = Evidence {
            history: history(),
            lineage,
            generations,
            reconciled: Reconciliation {
                links: timeline,
                transfers: timeline,
                holds: timeline,
                pins: timeline,
            },
        };
        Self {
            evidence: Arc::new(RwLock::new(proof)),
            accepted: Mutex::default(),
        }
    }
}

impl Witness for Supervisor {
    type Guard = OwnedRwLockReadGuard<Evidence>;

    fn hold(&self, _: Action<'_>) -> Result<Inspection<Self::Guard>, SnapshotError> {
        let guard = self
            .evidence
            .clone()
            .try_read_owned()
            .map_err(|_| SnapshotError::Uncertain)?;
        Ok(Inspection {
            evidence: guard.clone(),
            guard,
            decision: None,
        })
    }

    fn reserve(&self, key: SnapshotKey) -> Result<(), SnapshotError> {
        assert!(self.accepted.lock().unwrap().insert(key.id));
        Ok(())
    }

    fn rotate(&self, _: History, _: Timeline) -> Result<(), SnapshotError> {
        Err(SnapshotError::Forbidden)
    }
}

pub enum Catalog {
    Sqlite(SqlitePool),
    Postgres(Postgres),
}

pub enum ReleaseLock {
    Sqlite(sqlx::Transaction<'static, sqlx::Sqlite>),
    Postgres(sqlx::Transaction<'static, sqlx::Postgres>),
}

impl ReleaseLock {
    pub async fn unlock(self) {
        match self {
            Self::Sqlite(tx) => tx.rollback().await.unwrap(),
            Self::Postgres(tx) => tx.rollback().await.unwrap(),
        }
    }
}

impl Catalog {
    pub async fn lock_release(&self) -> ReleaseLock {
        match self {
            Self::Sqlite(pool) => {
                ReleaseLock::Sqlite(pool.begin_with("BEGIN IMMEDIATE").await.unwrap())
            }
            Self::Postgres(db) => {
                let mut tx = db.pool.begin().await.unwrap();
                sqlx::query("lock table storage_writes in share mode")
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                ReleaseLock::Postgres(tx)
            }
        }
    }

    pub async fn block_publications(&self) {
        // Refuse releases for the current publications only. Later archives
        // can still settle while these tombstones rotate in the retry queue.
        match self {
            Self::Sqlite(pool) => sqlx::raw_sql(
                "create table blocked as select object_id from storage_writes;
                 create trigger stop_release before update of release_id on storage_writes
                 when old.object_id in (select object_id from blocked)
                 begin select raise(ignore); end",
            )
            .execute(pool)
            .await
            .unwrap()
            .rows_affected(),
            Self::Postgres(db) => sqlx::raw_sql(
                "create table blocked as select object_id from storage_writes;
                 create function skip_release() returns trigger language plpgsql as $$
                 begin if exists(select from blocked where object_id = OLD.object_id)
                 then return null; end if; return NEW; end; $$;
                 create trigger stop_release before update of release_id on storage_writes
                 for each row execute function skip_release();",
            )
            .execute(&db.pool)
            .await
            .unwrap()
            .rows_affected(),
        };
    }

    pub async fn recover(&self) {
        const RESUME: &str = "delete from blocked";
        match self {
            Self::Sqlite(pool) => sqlx::query(RESUME)
                .execute(pool)
                .await
                .unwrap()
                .rows_affected(),
            Self::Postgres(db) => sqlx::query(RESUME)
                .execute(&db.pool)
                .await
                .unwrap()
                .rows_affected(),
        };
    }
}

pub struct Site {
    pub installation: Arc<Installation<Supervisor>>,
    pub witness: Arc<Supervisor>,
    pub catalog: Catalog,
    pub owner: Arc<ArchiveOwner>,
    host: HostDatabase,
    filament: Filament,
    location: LocationId,
    database: Option<Postgres>,
    root: TempDir,
}

impl Site {
    pub async fn new() -> Self {
        let root = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let path = root.path().canonicalize().unwrap();
        let managed = path.join("objects");
        tokio::fs::create_dir(&managed).await.unwrap();
        let roots = [("local".into(), managed)].into();
        let (storage, catalog, database) = match selected_engine() {
            Engine::Sqlite => {
                let pool = SqlitePool::connect_with(
                    SqliteConnectOptions::new()
                        .filename(path.join("catalog.db"))
                        .create_if_missing(true),
                )
                .await
                .unwrap();
                (
                    LocalRegistry::sqlite(pool.clone(), roots).await.unwrap(),
                    Catalog::Sqlite(pool),
                    None,
                )
            }
            Engine::Postgres => {
                let db = postgres().await;
                (
                    LocalRegistry::postgres(db.pool.clone(), roots)
                        .await
                        .unwrap(),
                    Catalog::Postgres(db),
                    Some(postgres().await),
                )
            }
        };
        let lineage = storage.installation().await.unwrap().lineage;
        let location = storage.register("local", "Archives").await.unwrap().id;
        let witness = Arc::new(Supervisor::new(lineage));
        let filament = Filament::connect(None, &path.join("filament.db"))
            .await
            .unwrap();
        filament.migrate().await.unwrap();
        Self {
            installation: Arc::new(Installation::new(
                storage,
                witness.clone(),
                history(),
                lineage,
            )),
            witness,
            catalog,
            owner: open(&root, database.as_ref()).await,
            host: HostDatabase::start_sqlite().await,
            filament,
            location,
            database,
            root,
        }
    }

    pub async fn reopen(&mut self) {
        self.owner = open(&self.root, self.database.as_ref()).await;
    }

    pub async fn replace_timeline(&self, timeline: Uuid) {
        const RESTORE: &str = "update observation_owner set timeline = $1";
        match &self.database {
            Some(db) => {
                sqlx::query(RESTORE)
                    .bind(timeline)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            None => {
                let pool = SqlitePool::connect_with(
                    SqliteConnectOptions::new().filename(self.root.path().join("owner.db")),
                )
                .await
                .unwrap();
                sqlx::query(RESTORE)
                    .bind(timeline)
                    .execute(&pool)
                    .await
                    .unwrap();
                pool.close().await;
            }
        }
    }

    pub fn bind(
        &self,
        owner: Arc<ArchiveOwner>,
        namespace: Uuid,
    ) -> Result<(ArchiveRelease<Supervisor>, ScopeIssuer<HandoffScope>), SnapshotError> {
        let image = |id: Uuid| HostImage {
            namespace: id.into(),
            directory: self.root.path().canonicalize().unwrap(),
            requirements: vec![],
        };
        let owners = Owners {
            release: Release {
                product: Product::Filament,
                build: ReleaseBuild([9; 32]),
            },
            host: image(Uuid::from_u128(10)),
            storage: image(Uuid::from_u128(20)),
            peers: vec![self.filament.snapshot(image(Uuid::from_u128(30)))],
        };
        let (issuer, access) = bind_scope();
        let release = self.installation.bind_archives(
            self.host.pool.clone(),
            access,
            owners,
            owner,
            image(namespace),
        )?;
        Ok((release, issuer))
    }

    pub fn connect(&self) -> ArchiveRelease<Supervisor> {
        self.bind(self.owner.clone(), NAMESPACE).unwrap().0
    }

    pub async fn publish(&self, id: Uuid, deadline: i64) -> ObjectRef {
        let (grant, access) = bind_owner(NAMESPACE.into());
        let port = self.installation.storage().objects(access);
        let archives = self.owner.observations().archives(&port, &grant);
        let series = Series {
            source: Uuid::from_u128(3).into(),
            generation: Uuid::from_u128(4).into(),
            device: Uuid::from_u128(5).into(),
            channel: Uuid::from_u128(6).into(),
            capability: Capability::Temperature,
        };
        let place = Uuid::from_u128(7).into();
        let key = ChunkKey {
            archive: id,
            ordinal: 0,
            binding: GraphBinding {
                series,
                resource: Resource::Place(place),
                revision: Uuid::from_u128(8).into(),
            },
            range: TimeRange::new(at(0), at(10)).unwrap(),
        };
        let chunk = Chunk::encode(
            key,
            &[Observation {
                series,
                id: Uuid::from_u128(9).into(),
                observed_at: at(5),
                reading: Reading::Unavailable,
            }],
        )
        .unwrap();
        let plan = Plan {
            session: Session::drying(Uuid::new_v5(&id, b"drying"), place),
            outcome: Outcome::Interrupted,
            expires_at: Some(at(deadline)),
            location: self.location,
            frames: vec![chunk.frame()],
            gaps: vec![],
        };
        archives.prepare(&plan).await.unwrap();
        archives.stage(&chunk).await.unwrap();
        archives.finalize(id).await.unwrap().objects[0]
    }

    pub async fn published(&self, id: Uuid) -> Result<ObjectRef, ArchiveError> {
        let (grant, access) = bind_owner(NAMESPACE.into());
        let port = self.installation.storage().objects(access);
        let archives = self.owner.observations().archives(&port, &grant);
        Ok(archives.published(id).await?.objects[0])
    }

    pub async fn readable(&self, reference: ObjectRef) -> Result<usize, StorageError> {
        let (grant, access) = bind_owner(NAMESPACE.into());
        let port = self.installation.storage().objects(access);
        let range = ByteRange {
            offset: 0,
            length: 1,
        };
        let mut reader = port.open_range(&grant, reference, range).await?;
        reader.read(&mut [0]).await
    }
}

async fn open(root: &TempDir, database: Option<&Postgres>) -> Arc<ArchiveOwner> {
    let owner = match database {
        Some(db) => ArchiveOwner::postgres(&db.url, history()).await,
        None => ArchiveOwner::sqlite(&root.path().join("owner.db"), history()).await,
    };
    Arc::new(owner.unwrap())
}

pub fn request() -> HandoffScope {
    HandoffScope {
        key: SnapshotKey {
            history: history(),
            id: Uuid::from_u128(80).into(),
        },
        action: HandoffAction::Request,
    }
}
