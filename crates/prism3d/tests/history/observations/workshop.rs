//! The two owners share neither a database nor a pool. Keep both databases
//! alive when replacing the running owner, grant issuer and printer sessions.

use std::{num::NonZeroU16, pin::Pin, sync::Arc, time::Duration};

use chrono::{TimeDelta, Utc};
use printer_service::database::Engine;
use prism3d::Sessions;
use prism3d_contracts::{
    host::identity_v1::{
        Action, Admission, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError,
        ProfileId, bind_caller_audience,
    },
    observations::{
        capture_v1::{Phase, Purpose, Sampling, Schedule},
        measurements_v1::{ResourceOwner, bind_reader},
    },
    snapshots_v1::History,
    storage::objects_v1::policies::Catalog,
};
use prism3d_observations::{GraphPolicy, Observations, PrinterHistory};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};
use uuid::Uuid;

use crate::common;

// Only the policy editor is a fixture. HTTP and SSE use Host's real admission.
struct Editor(CallerAudience);

type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Editor {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(async { Err(IdentityError::Forbidden) })
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Decision<'a> {
        Box::pin(async move {
            assert_eq!(action, Action::Administer);
            Ok(Admission::Profile(*self.0.evidence(caller)?))
        })
    }
}

pub(super) enum Storage {
    Sqlite(tempfile::TempDir),
    Postgres(test_support::Postgres),
}

impl Storage {
    pub async fn new(db: &common::Database) -> Self {
        match db.pool.engine() {
            Engine::Sqlite => Self::Sqlite(tempfile::tempdir().unwrap()),
            Engine::Postgres => Self::Postgres(test_support::postgres().await),
        }
    }

    /// Mount Settings on the actual poll recipient instead of using Editor.
    pub async fn serve_with_capture(&self, db: &common::Database) -> common::App {
        let owner = self.open().await;
        let provider = common::test_provider();
        let cookie = common::admin_cookie(&db.host_pool, provider.id).await;
        let options = common::Options {
            providers: vec![provider],
            ..Default::default()
        };
        common::serve_with_bindings(
            db,
            options,
            Some(cookie),
            async |identity, sessions, routes| {
                let (issuer, access) = bind_reader(ResourceOwner::Machines);
                let directory = printer_service::capture_names(db.pool.clone(), identity.clone());
                let port = owner
                    .printer_history(access, identity, NonZeroU16::MIN, GraphPolicy::default())
                    .await
                    .unwrap();
                *sessions = sessions.clone().with_history(issuer, port.clone());
                *routes = Arc::new(move |state, _| {
                    let routes = prism3d_host::capture::local_routes(
                        state.identity.clone(),
                        Some(port.clone()),
                        prism3d_host::capture::Offer::Printers,
                    );
                    prism3d_host::capture::with_display(routes, vec![directory.clone()])
                });
            },
        )
        .await
    }

    async fn open(&self) -> Arc<Observations> {
        let history = History {
            installation: Uuid::from_u128(1).into(),
            timeline: Uuid::from_u128(2).into(),
        };
        let owner = match self {
            Self::Sqlite(dir) => {
                Observations::sqlite(&dir.path().join("history.db"), history).await
            }
            Self::Postgres(db) => Observations::postgres(&db.url, history).await,
        };
        Arc::new(owner.unwrap())
    }
}

pub(super) struct Workshop {
    pub app: common::App,
    pub owner: Arc<Observations>,
    pub history: Arc<PrinterHistory>,
    pub editor: Caller,
    pub db: common::Database,
    storage: Storage,
    schedule: Schedule,
}

impl Workshop {
    pub async fn new() -> Self {
        // Count only changes during printing, regardless of how many polls
        // the session needs. All capture purposes are off while paused.
        Self::start(
            Schedule::from([((Phase::Print, Purpose::History), Sampling::OnChange)]),
            None,
        )
        .await
    }

    pub async fn archiving() -> Self {
        Self::archiving_with(None).await
    }

    pub async fn archiving_with(catalog: Option<Arc<dyn Catalog>>) -> Self {
        Self::start(
            Schedule::from([
                ((Phase::Print, Purpose::Archive), Sampling::OnChange),
                ((Phase::Print, Purpose::History), Sampling::OnChange),
                ((Phase::Print, Purpose::PreEvent), Sampling::OnChange),
                ((Phase::Idle, Purpose::History), Sampling::OnChange),
            ]),
            catalog,
        )
        .await
    }

    async fn start(schedule: Schedule, catalog: Option<Arc<dyn Catalog>>) -> Self {
        let db = common::database().await;
        let storage = Storage::new(&db).await;
        let mut owner = storage.open().await;
        if let Some(catalog) = catalog {
            owner = Arc::new(
                Arc::into_inner(owner)
                    .unwrap()
                    .with_archive_policies(catalog),
            );
        }
        let (app, history, editor) = serve(&db, &owner, Startup::Fresh, &schedule).await;
        Self {
            app,
            owner,
            history,
            editor,
            db,
            storage,
            schedule,
        }
    }

    pub async fn reopen(&self) -> Arc<Observations> {
        self.storage.open().await
    }

    /// Reopen both services after the test has stopped the previous sessions.
    pub async fn restart(&mut self) {
        self.owner = self.reopen().await;
        (self.app, self.history, self.editor) =
            serve(&self.db, &self.owner, Startup::Restart, &self.schedule).await;
        self.app.state.printer.resume().await.unwrap();
    }

    /// Count physical series, including any extra copy a job reader might create.
    pub async fn series_count(&self) -> i64 {
        const COUNT: &str = "select count(*) from observation_series";
        match &self.storage {
            Storage::Sqlite(dir) => {
                let mut conn = SqliteConnectOptions::new()
                    .filename(dir.path().join("history.db"))
                    .read_only(true)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query_scalar(COUNT)
                    .fetch_one(&mut conn)
                    .await
                    .unwrap()
            }
            Storage::Postgres(db) => sqlx::query_scalar(COUNT).fetch_one(&db.pool).await.unwrap(),
        }
    }

    /// Interrupt only the disposable Observations journal, never Machines or Host.
    pub async fn change_journal(&self, sql: &'static str) {
        match &self.storage {
            Storage::Sqlite(dir) => {
                let mut conn = SqliteConnectOptions::new()
                    .filename(dir.path().join("history.db"))
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(sql).execute(&mut conn).await.unwrap();
            }
            Storage::Postgres(db) => {
                sqlx::query(sql).execute(&db.pool).await.unwrap();
            }
        }
    }
}

enum Startup {
    Fresh,
    Restart,
}

async fn serve(
    db: &common::Database,
    owner: &Arc<Observations>,
    startup: Startup,
    schedule: &Schedule,
) -> (common::App, Arc<PrinterHistory>, Caller) {
    let (host, audience) = bind_caller_audience();
    let admin = host.issue(ProfileId::from(Uuid::from_u128(3)));
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let policy = GraphPolicy::new(vec![], Some(TimeDelta::days(7))).unwrap();
    let port = owner
        .clone()
        .printer_history(access, Arc::new(Editor(audience)), NonZeroU16::MIN, policy)
        .await
        .unwrap();
    let mut settings = port.settings(&admin).await.unwrap();
    match startup {
        Startup::Fresh => {
            settings.configuration.workshop = schedule.clone();
            port.apply(&admin, settings, Utc::now()).await.unwrap();
        }
        Startup::Restart => assert_eq!(&settings.configuration.workshop, schedule),
    }
    let options = common::Options {
        sessions: Sessions::new(Duration::from_millis(50)).with_history(issuer, port.clone()),
        ..Default::default()
    };
    (common::serve_with(db, options).await, port, admin)
}
