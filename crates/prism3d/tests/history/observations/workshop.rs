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
};
use prism3d_observations::{GraphPolicy, Observations};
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

enum Storage {
    Sqlite(tempfile::TempDir),
    Postgres(test_support::Postgres),
}

impl Storage {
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
    pub db: common::Database,
    storage: Storage,
}

impl Workshop {
    pub async fn new() -> Self {
        Self::start(Startup::Fresh).await
    }

    pub async fn archiving() -> Self {
        Self::start(Startup::Archiving).await
    }

    async fn start(startup: Startup) -> Self {
        let db = common::database().await;
        let storage = match db.pool.engine() {
            Engine::Sqlite => Storage::Sqlite(tempfile::tempdir().unwrap()),
            Engine::Postgres => Storage::Postgres(test_support::postgres().await),
        };
        let owner = storage.open().await;
        let app = serve(&db, &owner, startup).await;
        Self {
            app,
            owner,
            db,
            storage,
        }
    }

    pub async fn reopen(&self) -> Arc<Observations> {
        self.storage.open().await
    }

    /// Reopen both services after the test has stopped the previous sessions.
    pub async fn restart(&mut self) {
        self.owner = self.reopen().await;
        self.app = serve(&self.db, &self.owner, Startup::Restart).await;
        self.app.state.printer.resume().await.unwrap();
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
    Archiving,
    Restart,
}

async fn serve(db: &common::Database, owner: &Arc<Observations>, startup: Startup) -> common::App {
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
    // Count only changes during printing, regardless of how many polls the
    // session needs. In particular, all capture purposes are off while paused.
    let schedule = Schedule::from([((Phase::Print, Purpose::History), Sampling::OnChange)]);
    match startup {
        Startup::Archiving => {
            settings.configuration.workshop = Schedule::from([
                ((Phase::Print, Purpose::Archive), Sampling::OnChange),
                ((Phase::Print, Purpose::History), Sampling::OnChange),
                ((Phase::Idle, Purpose::History), Sampling::OnChange),
            ]);
            port.apply(&admin, settings, Utc::now()).await.unwrap();
        }
        Startup::Fresh => {
            settings.configuration.workshop = schedule;
            port.apply(&admin, settings, Utc::now()).await.unwrap();
        }
        Startup::Restart => assert_eq!(settings.configuration.workshop, schedule),
    }
    let options = common::Options {
        sessions: Sessions::new(Duration::from_millis(50)).with_history(issuer, port),
        ..Default::default()
    };
    common::serve_with(db, options).await
}
