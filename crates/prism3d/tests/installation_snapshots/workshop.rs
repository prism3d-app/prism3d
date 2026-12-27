use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use filament_service::Database as Filament;
use printer_service::database::Engine;
use prism3d::custody::{Installation, Owners, Session};
use prism3d_contracts::host::production_access_v1::RecordedSubmitter;
use prism3d_contracts::snapshots_v1::{
    Artifact, ExternalRequirement, Grant, HandoffAction, HandoffScope, History,
    InstallationSnapshots, Product, Release, ReleaseBuild, ScopeIssuer, SnapshotBytes,
    SnapshotError, SnapshotKey, bind_scope,
};
use prism3d_host::snapshots::{Coordinator, HostImage};
use prism3d_storage::registry::LocalRegistry;
use project_service::{Database as ProjectDatabase, Pool as Projects};
use sqlx::sqlite::SqliteConnectOptions;
use tempfile::TempDir;
use test_support::{HostDatabase, Postgres, postgres};
use uuid::Uuid;

use crate::common::MachinesDatabase;
use crate::fixture::{Database as Production, owner};
use crate::observations::Archive;
use crate::witness::Supervisor;

pub(super) const RELEASE: Release = Release {
    product: Product::Workshop,
    build: ReleaseBuild([17; 32]),
};

pub(super) fn point() -> SnapshotKey {
    SnapshotKey {
        history: History {
            installation: Uuid::from_u128(51).into(),
            timeline: Uuid::from_u128(52).into(),
        },
        id: Uuid::from_u128(53).into(),
    }
}

pub(super) struct Workshop {
    pub(super) machines: MachinesDatabase,
    host: HostDatabase,
    pub(super) installation: Installation<Supervisor>,
    production: Production,
    queue: production_service::Store,
    projects: Projects,
    filament: Filament,
    pub(super) archive: Arc<Archive>,
    pub(super) supervisor: Arc<Supervisor>,
    pub(super) images: TempDir,
    pub(super) files: TempDir,
    _postgres: Vec<Postgres>,
    pub(super) catalog: Catalog,
}

pub(super) enum Catalog {
    Sqlite(sqlx::SqlitePool),
    Postgres(sqlx::PgPool),
}

fn storage_roots(root: &std::path::Path) -> std::collections::BTreeMap<String, std::path::PathBuf> {
    [
        ("primary".into(), root.join("objects")),
        ("archive".into(), root.join("archive")),
    ]
    .into()
}

// CI selects Machines twice. Put Projects and Production on its
// engine, and the other four owners on the opposite engine.
async fn databases(
    engine: Engine,
    root: &std::path::Path,
) -> (
    HostDatabase,
    Production,
    ProjectDatabase,
    Filament,
    LocalRegistry,
    Catalog,
    Vec<Postgres>,
) {
    let roots = storage_roots(root);
    for directory in roots.values() {
        tokio::fs::create_dir(directory).await.unwrap();
    }
    match engine {
        Engine::Postgres => {
            let db = postgres().await;
            let pool = sqlx::SqlitePool::connect_with(
                SqliteConnectOptions::new()
                    .filename(root.join("storage.sqlite"))
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            (
                HostDatabase::start_sqlite().await,
                Production::Postgres(postgres().await),
                ProjectDatabase::postgres(db.url.clone()).unwrap(),
                Filament::connect(None, &root.join("filament.sqlite"))
                    .await
                    .unwrap(),
                LocalRegistry::sqlite(pool.clone(), roots).await.unwrap(),
                Catalog::Sqlite(pool),
                vec![db],
            )
        }
        Engine::Sqlite => {
            let catalog = postgres().await;
            let inventory = postgres().await;
            (
                HostDatabase::start_postgres().await,
                Production::sqlite().await,
                ProjectDatabase::Sqlite(root.join("projects.sqlite")),
                Filament::Postgres(inventory.pool.clone()),
                LocalRegistry::postgres(catalog.pool.clone(), roots)
                    .await
                    .unwrap(),
                Catalog::Postgres(catalog.pool.clone()),
                vec![catalog, inventory],
            )
        }
    }
}

impl Workshop {
    pub(super) async fn new() -> Self {
        let workshop = Self::with_live_graph().await;
        workshop
            .archive
            .prune(workshop.installation.storage())
            .await;
        workshop
    }

    pub(super) async fn with_live_graph() -> Self {
        let machines = MachinesDatabase::new().await;
        let files = tempfile::tempdir().unwrap();
        let root = files.path().canonicalize().unwrap();
        let (host, production, projects, filament, storage, catalog, mut databases) =
            databases(machines.pool.engine(), &root).await;
        let queue = production.open().await;
        production
            .seed(RecordedSubmitter {
                profile: Uuid::from_u128(31).into(),
                revision: Uuid::from_u128(32).into(),
            })
            .await;
        filament.migrate().await.unwrap();
        // Record enrollment at first creation, before any recovery exercise.
        let lineage = storage.installation().await.unwrap().lineage;
        let supervisor = Arc::new(Supervisor::new(lineage));
        let images = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let server = match machines.pool.engine() {
            Engine::Sqlite => {
                databases.push(postgres().await);
                Some(databases.last().unwrap().url.as_str())
            }
            Engine::Postgres => None,
        };
        let archive = Arc::new(Archive::publish(&storage, &root, server).await);
        Self {
            machines,
            host,
            production,
            queue,
            filament,
            supervisor: supervisor.clone(),
            images,
            projects: Projects::connect(&projects).await.unwrap(),
            archive,
            installation: Installation::new(storage, supervisor, point().history, lineage),
            files,
            catalog,
            _postgres: databases,
        }
    }

    pub(super) fn owners(&self) -> Owners {
        let config = |id| HostImage {
            namespace: Uuid::from_u128(id).into(),
            directory: self.images.path().canonicalize().unwrap(),
            requirements: vec![],
        };
        let mut host = config(1);
        host.requirements
            .push(ExternalRequirement::Key(Uuid::from_u128(81).into()));
        let mut filament = config(5);
        filament
            .requirements
            .push(ExternalRequirement::Data(Uuid::from_u128(82).into()));
        Owners {
            release: RELEASE,
            host,
            storage: config(2),
            peers: vec![
                self.archive.participant(config(3)),
                self.queue.snapshot(config(4)),
                self.filament.snapshot(filament),
                self.machines.pool.snapshot(config(6), None),
                self.projects.snapshot(config(7), None),
            ],
        }
    }

    pub(super) fn bind(&self, owners: Owners) -> Result<Client, SnapshotError> {
        let (issuer, access) = bind_scope();
        let port = self
            .installation
            .bind(self.host.pool.clone(), access, owners)?;
        Ok(Client { port, issuer })
    }

    pub(super) fn connect(&self) -> Client {
        self.bind(self.owners()).unwrap()
    }

    pub(super) async fn restart_storage(&mut self) {
        let root = self.files.path().canonicalize().unwrap();
        let roots = storage_roots(&root);
        let storage = match &self.catalog {
            Catalog::Sqlite(pool) => LocalRegistry::sqlite(pool.clone(), roots).await,
            Catalog::Postgres(pool) => LocalRegistry::postgres(pool.clone(), roots).await,
        }
        .unwrap();
        let record = self.supervisor.record.read().await;
        self.installation = Installation::new(
            storage,
            self.supervisor.clone(),
            record.proof.history,
            record.proof.lineage,
        );
    }

    pub(super) async fn change_live_data(&self) {
        let changed = owner!(
            &self.production,
            pool,
            sqlx::query("update plate_requests set copies = copies + 1")
                .execute(pool)
                .await
                .unwrap()
                .rows_affected()
        );
        assert_eq!(changed, 51);
        let update =
            "update filament_inventory_history set revision = revision + 1 returning revision";
        let revision: i64 = match &self.filament {
            Filament::Postgres(pool) => sqlx::query_scalar(update).fetch_one(pool).await.unwrap(),
            Filament::Sqlite(pool) => sqlx::query_scalar(update).fetch_one(pool).await.unwrap(),
        };
        assert_eq!(revision, 1);
        self.archive.unlink(self.installation.storage()).await;
    }
}

pub(super) struct Client {
    pub(super) port: Arc<Coordinator<Session<Supervisor>>>,
    issuer: ScopeIssuer<HandoffScope>,
}

impl Client {
    pub(super) fn grant(&self, action: HandoffAction) -> Grant<HandoffScope> {
        self.grant_for(point(), action)
    }

    pub(super) fn grant_for(&self, key: SnapshotKey, action: HandoffAction) -> Grant<HandoffScope> {
        self.issuer.issue(HandoffScope { key, action })
    }

    pub(super) async fn open(
        &self,
        artifact: Artifact,
    ) -> Result<Box<dyn SnapshotBytes>, SnapshotError> {
        self.open_for(point(), artifact).await
    }

    pub(super) async fn open_for(
        &self,
        key: SnapshotKey,
        artifact: Artifact,
    ) -> Result<Box<dyn SnapshotBytes>, SnapshotError> {
        self.port
            .open(
                &self.grant_for(key, HandoffAction::Open(artifact)),
                key,
                artifact,
            )
            .await
    }
}
