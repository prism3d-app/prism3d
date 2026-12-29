//! Release registration and recovery with independent deployment custody.

mod common;

use std::{future::pending, sync::Arc, time::Duration};

use automations_service::{
    ReceiptPage, StartError,
    ports::{Admission, Custody, Mount, MountGeneration},
};
use chrono::{DateTime, Utc};
use prism3d::automations::{
    Database, Deployment, Installation, NotificationDelivery, OpenError, Registration, Runtime,
};
use prism3d_contracts::{
    automations_v1::{Error, Problem},
    snapshot_owner_v2::{Action, Module, Owner},
    snapshots_v1::{DatabaseFormat, History, OwnerVersion, Product, SchemaVersion, SnapshotKey},
};
use prism3d_host::{
    Host, LocalIdentity,
    notifications::automation::{HistoryHold, Lineage},
};
use prism3d_snapshots::Config;
use tempfile::TempDir;
use test_support::{HostDatabase, Postgres};
use tokio::{
    sync::{Notify, RwLock},
    time::{advance, pause, resume, timeout},
};
use uuid::Uuid;

#[tokio::test]
async fn standalone_projects_never_requests_registration_or_a_database() {
    let projects = Installation::new(Product::Projects);
    let owner = projects
        .open(|| panic!("Projects has no Automations configuration"))
        .await
        .unwrap();
    assert!(owner.is_none());
}

#[tokio::test]
async fn each_selected_release_registers_one_owner_even_without_input_adapters() {
    for product in [Product::Printers, Product::Filament, Product::Workshop] {
        let release = Release::new(product).await;
        let store = Store::sqlite();
        let runtime = release.open(&store, original()).await.unwrap();
        assert_eq!(runtime.snapshot().owner, registered());
        assert!(matches!(
            release
                .installation
                .open(|| panic!("duplicate configuration"))
                .await,
            Err(OpenError::AlreadyOpen)
        ));
        assert_eq!(runtime.reconcile().await, Ok(None));
    }
}

#[tokio::test]
async fn unavailable_or_stale_mount_cannot_initialize_a_store() {
    let release = Release::new(Product::Workshop).await;
    for store in Store::both().await {
        let writer = release.witness.approval.write().await;
        assert!(matches!(
            release.open(&store, original()).await,
            Err(OpenError::Owner(StartError::Custody(Error::Dependency(
                Problem::Unavailable
            ))))
        ));
        drop(writer);
        assert!(matches!(
            release.open(&store, replacement()).await,
            Err(OpenError::Owner(StartError::Diverged))
        ));
        store.assert_uninitialized().await;
        let runtime = release.open(&store, original()).await.unwrap();
        assert_eq!(runtime.reconcile().await, Ok(None));
    }
}

#[tokio::test]
async fn unverifiable_host_history_does_not_register_an_automation_owner() {
    let release = Release::new(Product::Filament).await;
    let store = Store::sqlite();
    let history = original().history;
    for host in [
        History {
            installation: Uuid::from_u128(51).into(),
            ..history
        },
        History {
            timeline: Uuid::nil().into(),
            ..history
        },
    ] {
        assert!(matches!(
            release
                .open_with_host_history(&store, original(), host)
                .await,
            Err(OpenError::Registration(Error::Dependency(Problem::Gap)))
        ));
        store.assert_uninitialized().await;
    }
}

#[tokio::test]
async fn an_empty_v2_restore_cannot_resume_after_a_clean_receipt_scan() {
    for store in Store::both().await {
        let release = Release::new(Product::Workshop).await;
        let runtime = release.open(&store, original()).await.unwrap();
        let bytes = {
            let _fence = release.witness.approval.write().await;
            capture(&runtime, &store).await
        };
        drop(runtime);
        let restored = store.restore(&bytes).await;

        // Even a known mount cannot attest to a different timeline.
        let mut wrong = replacement();
        wrong.history.timeline = Uuid::from_u128(91).into();
        *release.witness.approval.write().await = (wrong, Admission::Recovery);
        assert!(matches!(
            release.open(&restored, wrong).await,
            Err(OpenError::Owner(StartError::Diverged))
        ));

        // The deployment recognizes the copy but cannot verify lineage
        // and input coverage beyond this cut.
        *release.witness.approval.write().await = (replacement(), Admission::Recovery);
        let mut reader = release.open(&restored, replacement()).await.unwrap();
        assert_eq!(
            reader.reconcile_receipts(None).await,
            Ok(ReceiptPage {
                settled: 0,
                unresolved: 0,
                lookup_errors: vec![],
                next: None,
            })
        );
        assert_eq!(reader.reconcile().await, Err(Problem::Gap.into()));
        assert_eq!(
            timeout(Duration::from_secs(5), reader.run(pending())).await,
            Ok(Err(Problem::Gap.into()))
        );
    }
}

#[tokio::test]
async fn a_running_loop_reports_lost_custody_and_rechecks_it_on_supervised_restart() {
    for store in Store::both().await {
        let release = Release::new(Product::Workshop).await;
        let runtime = release.open(&store, original()).await.unwrap();
        pause();
        test_support::without_auto_advance(async {
            let mut worker = Box::pin(runtime.run(pending()));
            tokio::select! {
                biased;
                () = release.witness.waiting.notified() => {}
                result = &mut worker => panic!("worker stopped at startup: {result:?}"),
            }
            assert_eq!(runtime.run(async {}).await, Err(Error::Conflict));
            // With no adapters the hints channel closes. Keep polling the
            // worker through any resulting catch-up holding read custody.
            let mut writer = tokio::select! {
                biased;
                result = &mut worker => panic!("worker stopped before custody loss: {result:?}"),
                writer = release.witness.approval.write() => writer,
            };
            // No owner hints. Cross the periodic tick including Tokio's rounding.
            advance(Duration::from_millis(2_001)).await;
            assert_eq!(worker.await, Err(Problem::Unavailable.into()));
            writer.1 = Admission::Recovery;
            drop(writer);
            assert_eq!(runtime.run(pending()).await, Err(Problem::Gap.into()));

            // Only independent reapproval of this same mount permits a
            // fresh sweep, followed by a clean supervisor shutdown.
            release.witness.approval.write().await.1 = Admission::Live;
            assert_eq!(
                runtime.run(release.witness.waiting.notified()).await,
                Ok(())
            );

            // Approval for another mount cannot be used by this handle.
            release.witness.approval.write().await.0 = replacement();
            assert_eq!(runtime.run(pending()).await, Err(Problem::Gap.into()));
        })
        .await
        .unwrap();
        resume();
    }
}

fn original() -> Mount {
    Mount {
        history: History {
            installation: Uuid::from_u128(1).into(),
            timeline: Uuid::from_u128(2).into(),
        },
        generation: MountGeneration(Uuid::from_u128(3)),
    }
}

fn replacement() -> Mount {
    Mount {
        generation: MountGeneration(Uuid::from_u128(4)),
        ..original()
    }
}

fn registered() -> Owner {
    Owner {
        module: Module::Automations,
        namespace: Uuid::from_u128(5).into(),
    }
}

struct Witness {
    approval: Arc<RwLock<(Mount, Admission)>>,
    waiting: Notify,
}

impl Deployment for Witness {
    fn custody(&self) -> Result<Custody, Error> {
        let guard = self
            .approval
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        Ok(Custody::from_guard(guard.0, guard.1, guard))
    }

    fn now(&self) -> DateTime<Utc> {
        // An empty worker asks for the clock when scheduling its next sweep.
        self.waiting.notify_waiters();
        DateTime::UNIX_EPOCH
    }
}

struct HostWitness(History);

impl Lineage for HostWitness {
    fn hold(&self) -> Result<HistoryHold, Error> {
        Ok(HistoryHold::new(self.0, ()))
    }
}

struct Release {
    installation: Installation,
    identity: LocalIdentity,
    _host: HostDatabase,
    witness: Arc<Witness>,
    staging: TempDir,
}

impl Release {
    async fn new(product: Product) -> Self {
        let host = HostDatabase::start_sqlite().await;
        let identity = LocalIdentity::new(Host {
            product: if product == Product::Filament {
                prism3d_host::Product::Filament
            } else {
                prism3d_host::Product::Prism3D
            },
            pool: host.pool.clone(),
            grant_fences: Default::default(),
            session_key: Arc::new(*common::session_key()),
            public_url: "https://workshop.example".into(),
            providers: Arc::default(),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            web_index: None,
            login_index: None,
        });
        let mut staging = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            staging.permissions(std::fs::Permissions::from_mode(0o700));
        }
        Self {
            installation: Installation::new(product),
            identity,
            _host: host,
            witness: Arc::new(Witness {
                approval: Arc::new(RwLock::new((original(), Admission::Live))),
                waiting: Notify::new(),
            }),
            staging: staging.tempdir().unwrap(),
        }
    }

    async fn open(&self, store: &Store, mount: Mount) -> Result<Runtime, OpenError> {
        self.open_with_host_history(
            store,
            mount,
            History {
                timeline: Uuid::from_u128(6).into(),
                ..original().history
            },
        )
        .await
    }

    async fn open_with_host_history(
        &self,
        store: &Store,
        mount: Mount,
        host_history: History,
    ) -> Result<Runtime, OpenError> {
        let file;
        let database = match store {
            Store::Sqlite(dir) => {
                file = dir.path().join("automations.db");
                Database::Sqlite(&file)
            }
            Store::Postgres(db) => Database::Postgres(&db.url),
        };
        let owner = self
            .installation
            .open(|| Registration {
                identity: self.identity.clone(),
                host_history,
                deployment: self.witness.clone(),
                mount,
                database,
                snapshot: Config {
                    namespace: registered().namespace,
                    directory: self.staging.path().canonicalize().unwrap(),
                    requirements: vec![],
                },
                delivery: NotificationDelivery::Host {
                    key: None,
                    lineage: Arc::new(HostWitness(host_history)),
                },
                machines: None,
                filament: None,
                capture: None,
            })
            .await?;
        Ok(owner.expect("selected release omitted Automations"))
    }
}

async fn capture(runtime: &Runtime, store: &Store) -> Vec<u8> {
    let participant = runtime.snapshot();
    let key = SnapshotKey {
        id: Uuid::from_u128(7).into(),
        history: original().history,
    };
    let grant = |action| participant.issuer.issue(registered().scope(key, action));
    let port = &participant.port;
    let report = port.capture(&grant(Action::Capture), key).await.unwrap();
    assert_eq!(report.owner, registered());
    assert_eq!(report.key, key);
    assert_eq!(report.objects, []);
    assert_eq!(report.requirements, []);
    let image = report.image;
    assert_eq!(image.owner_version, OwnerVersion(1));
    assert_eq!(image.schema_version, SchemaVersion(4));
    assert_eq!(
        image.format,
        match store {
            Store::Sqlite(_) => DatabaseFormat::SqliteOnlineBackup,
            Store::Postgres(_) => DatabaseFormat::PostgresExport,
        }
    );
    let mut reader = port
        .open(&grant(Action::Open(image)), key, image)
        .await
        .unwrap();
    let mut bytes = vec![];
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    assert!(!bytes.is_empty());
    assert_eq!(u64::try_from(bytes.len()).unwrap(), image.content.bytes);
    drop(reader);
    port.release(&grant(Action::Release), key).await.unwrap();
    bytes
}

enum Store {
    Sqlite(TempDir),
    Postgres(Postgres),
}

impl Store {
    fn sqlite() -> Self {
        Self::Sqlite(tempfile::tempdir().unwrap())
    }

    async fn both() -> [Self; 2] {
        [
            Self::sqlite(),
            Self::Postgres(test_support::postgres().await),
        ]
    }

    async fn assert_uninitialized(&self) {
        match self {
            Self::Sqlite(dir) => assert_eq!(dir.path().read_dir().unwrap().count(), 0),
            Self::Postgres(db) => {
                let count: i64 = sqlx::query_scalar(
                    "select count(*) from pg_tables where schemaname = 'public'",
                )
                .fetch_one(&db.pool)
                .await
                .unwrap();
                assert_eq!(count, 0);
            }
        }
    }

    async fn restore(&self, bytes: &[u8]) -> Self {
        match self {
            Self::Sqlite(_) => {
                let dir = tempfile::tempdir().unwrap();
                tokio::fs::write(dir.path().join("automations.db"), bytes)
                    .await
                    .unwrap();
                Self::Sqlite(dir)
            }
            Self::Postgres(_) => Self::Postgres(restore_postgres(bytes).await),
        }
    }
}

async fn restore_postgres(bytes: &[u8]) -> Postgres {
    let db = test_support::postgres().await;
    sqlx::migrate!("../../apps/automations/service/migrations/postgres")
        .run(&db.pool)
        .await
        .unwrap();
    // Migrations recreate the schema. The only application row in this
    // empty export must be the captured owner's history.
    for line in std::str::from_utf8(bytes).unwrap().lines() {
        let (table, row): (&str, serde_json::Value) = serde_json::from_str(line).unwrap();
        if table == "_sqlx_migrations" {
            continue;
        }
        assert_eq!(table, "automation_owner");
        sqlx::query(
            "insert into automation_owner
             select * from json_populate_record(null::automation_owner, $1::json)",
        )
        .bind(row)
        .execute(&db.pool)
        .await
        .unwrap();
    }
    db
}
