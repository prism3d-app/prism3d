//! Real Host admission, place assignments, capture, replay and rule journals.
//! The test owns all assignment mutations, deployment custody and delivery.

use std::{
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};

use automations_service::{
    Automations,
    ports::{
        Access, Admin, Admission, Custody, Execution, Inputs, Mount, MountGeneration, Notification,
    },
    readings::{ReadingAdmin, Readings},
};
use axum::http::{HeaderMap, header::COOKIE};
use chrono::{DateTime, Utc};
use filament_service::{Database, DatabaseConfig, place_climate::PlaceChannels};
use printer_service::database::Engine;
use prism3d_contracts::{
    automations_v1::{
        ActionId, Binding, Destination, DestinationId, DestinationRevision, Error, Fact, Metric,
        Mode, Operation, OutcomeOfDelivery, Place, Problem, Resource, Rule, RuleId, Status,
        Threshold, Trigger,
    },
    host::{
        automation_access_v1::{self, AdminHold, Grant, Permissions, RunHold},
        devices_v1::recovery,
        identity_v1::Caller,
    },
    observations::{
        capture_v1::{Consumer, Phase, Purpose, Required, Requirement, Sampling},
        measurements_v1::{self as m, BindingScope, Observation, ProducerGrant, ResourceOwner},
    },
    snapshots_v1::History,
};
use prism3d_host::{Host, LocalAutomationPermissions, LocalIdentity, Product};
use prism3d_observations::{
    Observations,
    capture::{self, Receipt, Recorder},
};
use test_support::{HostDatabase, Postgres};
use tokio::sync::{Mutex, Notify, RwLock};
use uuid::Uuid;

use super::common;

pub const fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
pub const RULE: RuleId = RuleId(id(30));
const DESTINATION: Destination = Destination {
    id: DestinationId(id(31)),
    revision: DestinationRevision(id(32)),
};

pub fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(1_735_689_600 + second, 0).unwrap()
}

fn mount() -> Mount {
    Mount {
        history: History {
            installation: id(1).into(),
            timeline: id(2).into(),
        },
        generation: MountGeneration(id(3)),
    }
}

pub fn rule(seconds: u64) -> Rule {
    Rule {
        condition: None,
        trigger: Trigger::Reading {
            resource: Resource::Location(Place(id(4))),
            binding: Binding(id(5)),
            metric: Metric::Watts,
            threshold: Some(Threshold {
                above: 50.,
                sustained: Duration::from_secs(seconds),
            }),
        },
        notify: DESTINATION,
        mode: Mode::Enabled,
    }
}

pub fn scope() -> BindingScope {
    BindingScope {
        resource: m::Resource::Place(id(4).into()),
        revision: id(5).into(),
        series: m::Series {
            source: id(6).into(),
            generation: id(7).into(),
            device: id(8).into(),
            channel: id(9).into(),
            capability: m::Capability::Power,
        },
        from: at(0),
        until: None,
    }
}

pub fn consumer() -> Consumer {
    Consumer {
        scope: scope(),
        requirements: vec![Requirement {
            rule: id(30).into(),
            detail: Required::EveryReading,
        }],
    }
}

#[derive(Default)]
pub struct Mail {
    pub pause: AtomicBool,
    pub started: Notify,
    pub resume: Notify,
    pub returned: Notify,
    sent: StdMutex<Vec<Fact>>,
}

struct Bound(Arc<Mail>);

impl Notification for Bound {
    fn send(&self, _: ActionId, fact: Fact) -> automations_service::ports::SendOutcome<'_> {
        Box::pin(async move {
            self.0.sent.lock().unwrap().push(fact);
            self.0.started.notify_one();
            if self.0.pause.load(Ordering::SeqCst) {
                self.0.resume.notified().await;
                self.0.returned.notify_one();
            }
            Ok(OutcomeOfDelivery::Delivered)
        })
    }
}

struct Interactive(ReadingAdmin);

impl Admin for Interactive {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            // All local Admins can inspect this shared place and fake
            // destination, even after detaching its sensor.
            if rule.notify != DESTINATION
                || !matches!(rule.trigger,
                Trigger::Reading { resource: Resource::Location(Place(place)), .. } if place == id(4))
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        })
    }

    fn inputs(&self, status: Status) -> Operation<'_, Inputs> {
        Box::pin(async move {
            Ok(Inputs {
                trigger: self.0.input(status).await?,
                condition: None,
            })
        })
    }
}

struct Release {
    permissions: LocalAutomationPermissions,
    grant: Grant,
    readings: Arc<Readings>,
    clock: Arc<AtomicI64>,
    mail: Arc<Mail>,
}

impl Access for Release {
    fn custody(&self) -> Result<Custody, Error> {
        Ok(Custody::from_guard(mount(), Admission::Live, ()))
    }

    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (&self.permissions, &self.grant)
    }

    fn admin<'a>(&'a self, hold: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(
            async move { Ok(Box::new(Interactive(self.readings.admin(hold))) as Box<dyn Admin>) },
        )
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            if hold.status().rule.notify != DESTINATION {
                return Err(Problem::Missing.into());
            }
            Ok(Execution {
                inputs: Inputs {
                    trigger: self.readings.execution(hold).await?,
                    condition: None,
                },
                destination: Box::new(Bound(self.mail.clone())),
            })
        })
    }

    fn now(&self) -> DateTime<Utc> {
        at(self.clock.load(Ordering::SeqCst))
    }
}

pub struct Workshop {
    files: tempfile::TempDir,
    servers: Option<[Postgres; 3]>,
    _host: HostDatabase,
    pub people: Host,
    pub enabler: Uuid,
    pub other_headers: HeaderMap,
    identity: LocalIdentity,
    pub admin: Caller,
    pub other: Caller,
    pub observations: Observations,
    pub recorder: Arc<Mutex<Recorder>>,
    pub producer: ProducerGrant,
    pub edits: Arc<RwLock<()>>,
    pub inventory: Database,
    pub mail: Arc<Mail>,
    clock: Arc<AtomicI64>,
}

pub enum SettlementBlock {
    Sqlite(sqlx::Transaction<'static, sqlx::Sqlite>),
    Postgres(sqlx::Transaction<'static, sqlx::Postgres>),
}

impl SettlementBlock {
    pub async fn release(self) {
        match self {
            Self::Sqlite(tx) => tx.rollback().await.unwrap(),
            Self::Postgres(tx) => tx.rollback().await.unwrap(),
        }
    }
}

async fn sign_in(host: &HostDatabase) -> (Host, LocalIdentity, Caller, Uuid, Caller, HeaderMap) {
    let provider = common::test_provider();
    let provider_id = provider.id;
    let people = Host {
        product: Product::Prism3D,
        pool: host.pool.clone(),
        grant_fences: Default::default(),
        session_key: Arc::new(*common::session_key()),
        public_url: "https://workshop.example".into(),
        providers: Arc::new(vec![provider]),
        http: reqwest::Client::new(),
        web_index: None,
        login_index: None,
    };
    let identity = LocalIdentity::new(people.clone());
    let login = async || {
        let cookie = match &host.pool {
            prism3d_host::HostPool::Postgres(pool) => common::admin_cookie(pool, provider_id).await,
            prism3d_host::HostPool::Sqlite(pool) => {
                let profile = Uuid::new_v4();
                let link = Uuid::new_v4();
                sqlx::query("insert into profiles (id,name,workshop_role) values ($1,'Workshop admin','admin')")
                    .bind(profile).execute(pool).await.unwrap();
                sqlx::query("insert into profile_sign_ins (profile_id,issuer,subject,provider_name,link_id) values ($1,$2,$3,'Test',$4)")
                    .bind(profile).bind(common::test_provider().issuer()).bind(profile.to_string()).bind(link)
                    .execute(pool).await.unwrap();
                format!(
                    "prism3d_session={}",
                    prism3d::session_cookie(common::session_key(), provider_id, link, profile, 0)
                )
            }
        };
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, cookie.parse().unwrap());
        let (caller, profile) = identity.verified_session(&headers).await.unwrap().unwrap();
        (caller, Uuid::from(profile), headers)
    };
    let (admin, enabler, _) = login().await;
    let (other, _, headers) = login().await;
    (people, identity, admin, enabler, other, headers)
}

// Fixture setup only. Production resolves the immutable assignment through
// PlaceChannels, never by reading the inventory database.
macro_rules! seed {
    ($db:expr, $query:expr) => {
        match $db {
            Database::Postgres(db) => $query.execute(db).await.unwrap().rows_affected(),
            Database::Sqlite(db) => $query.execute(db).await.unwrap().rows_affected(),
        }
    };
}

#[path = "combined.rs"]
mod combined;

async fn start_capture(
    observations: &Observations,
    identity: &LocalIdentity,
    admin: &Caller,
) -> (Recorder, ProducerGrant) {
    let series = scope().series;
    observations
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let mut recorder = observations
        .recorder(Arc::new(identity.clone()), 4.try_into().unwrap())
        .await
        .unwrap();
    let mut edit = recorder.policy().settings(admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::Detector), Sampling::Full);
    recorder.apply(admin, edit, at(0)).await.unwrap();
    let producer = recorder
        .register(series, vec![consumer()], Phase::Idle, at(0))
        .await
        .unwrap();
    (recorder, producer)
}

// Each owner opens its own pool. Retain the database lifetime, not three
// extra idle clients per parallel Testcontainers case.
async fn owner_database() -> Postgres {
    let db = test_support::postgres().await;
    db.pool.close().await;
    db
}

impl Workshop {
    pub async fn new() -> Self {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().canonicalize().unwrap();
        let host = match common::machines::selected_engine() {
            Engine::Sqlite => HostDatabase::start_sqlite().await,
            Engine::Postgres => HostDatabase::start_postgres().await,
        };
        let (people, identity, admin, enabler, other, other_headers) = sign_in(&host).await;
        let servers = match common::machines::selected_engine() {
            Engine::Sqlite => None,
            Engine::Postgres => Some([
                owner_database().await,
                owner_database().await,
                owner_database().await,
            ]),
        };
        let (config, observations) = match &servers {
            Some([inventory, obs, _]) => (
                DatabaseConfig::Postgres(inventory.url.clone()),
                Observations::postgres(&obs.url, mount().history)
                    .await
                    .unwrap(),
            ),
            None => (
                DatabaseConfig::Sqlite(root.join("inventory.db")),
                Observations::sqlite(&root.join("obs.db"), mount().history)
                    .await
                    .unwrap(),
            ),
        };
        let inventory = config.open().await.unwrap();
        seed!(
            &inventory,
            sqlx::query("insert into places (id,code,kind,name) values ($1,'DRY','dryer','Dryer')")
                .bind(id(4))
        );
        seed!(&inventory, sqlx::query(
            "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
             values ($1,$2,'power',$3,$4,$5,$6,'2025-01-01T00:00:00.000000Z')")
            .bind(id(4)).bind(id(5)).bind(id(6)).bind(id(7)).bind(id(8)).bind(id(9)));
        let (recorder, producer) = start_capture(&observations, &identity, &admin).await;
        Self {
            files,
            servers,
            _host: host,
            people,
            enabler,
            other_headers,
            identity,
            admin,
            other,
            observations,
            producer,
            inventory,
            recorder: Arc::new(Mutex::new(recorder)),
            edits: Arc::default(),
            mail: Arc::default(),
            clock: Arc::default(),
        }
    }

    pub fn path(&self) -> std::path::PathBuf {
        self.files.path().join("rules.db")
    }

    pub async fn block_settlement(&self) -> SettlementBlock {
        match &self.servers {
            Some([_, _, db]) => {
                let pool = sqlx::PgPool::connect(&db.url).await.unwrap();
                let mut tx = pool.begin().await.unwrap();
                sqlx::query("SELECT singleton FROM automation_owner FOR UPDATE")
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap();
                SettlementBlock::Postgres(tx)
            }
            None => {
                let options = sqlx::sqlite::SqliteConnectOptions::new().filename(self.path());
                let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
                SettlementBlock::Sqlite(pool.begin_with("BEGIN IMMEDIATE").await.unwrap())
            }
        }
    }

    pub fn channels(&self) -> Arc<PlaceChannels> {
        Arc::new(PlaceChannels::new(
            self.inventory.clone(),
            filament_service::Mode::Bundled,
        ))
    }

    pub async fn open(&self) -> Automations {
        self.open_in(mount().history).await
    }

    pub async fn open_in(&self, history: History) -> Automations {
        let (registration, bindings, access) =
            recovery::bind(ResourceOwner::Filament, self.channels());
        let detector = capture::recovery(self.recorder.clone(), access);
        let readings = Readings::new(
            bindings,
            registration,
            detector,
            self.edits.clone(),
            history,
        );
        let (grant, verifier) = automation_access_v1::bind();
        let release = Arc::new(Release {
            permissions: LocalAutomationPermissions::new(
                self.identity.clone(),
                verifier,
                mount().history,
            )
            .unwrap(),
            grant,
            readings: Arc::new(readings),
            clock: self.clock.clone(),
            mail: self.mail.clone(),
        });
        match &self.servers {
            Some([_, _, rules]) => Automations::postgres(&rules.url, mount(), release)
                .await
                .unwrap(),
            None => Automations::sqlite(&self.path(), mount(), release)
                .await
                .unwrap(),
        }
    }

    pub async fn sample(&self, second: i64, value: Option<f64>) {
        self.clock.store(second, Ordering::SeqCst);
        let observation = observation(second, value);
        assert_eq!(
            self.recorder
                .lock()
                .await
                .submit(&self.producer, observation)
                .await,
            Ok(Receipt::Committed)
        );
    }

    pub fn sent(&self) -> Vec<Fact> {
        self.mail.sent.lock().unwrap().clone()
    }

    pub async fn policy(&self, sampling: Sampling, at: DateTime<Utc>) {
        let mut recorder = self.recorder.lock().await;
        let mut edit = recorder.policy().settings(&self.admin).await.unwrap();
        edit.configuration
            .workshop
            .insert((Phase::Idle, Purpose::Detector), sampling);
        recorder.apply(&self.admin, edit, at).await.unwrap();
    }

    pub async fn detach(&self) {
        use prism3d_contracts::host::devices_v1::{BindingEdit, Capability, bind_device_host};
        let _edit = self.edits.write().await;
        let channels = self.channels();
        let host = Arc::new(self.identity.home_assistant_devices(id(7).into()));
        let (grant, devices) = bind_device_host(ResourceOwner::Filament, host, channels.clone());
        let edit = BindingEdit {
            resource: scope().resource,
            capability: Capability::Power,
            expected: Some(scope().revision),
            selection: None,
        };
        let change = channels
            .edit(&devices, &grant, &self.admin, edit)
            .await
            .unwrap();
        assert_eq!(change.closed.unwrap().revision, scope().revision);
    }

    pub async fn rebind(&mut self) {
        self.producer = self.replace().await;
    }

    // Simulate a committed owner rebind at a controlled instant. Use the
    // same physical series; neither a series check nor a graph key can tell
    // the two assignments apart.
    pub async fn replace(&self) -> ProducerGrant {
        let _edit = self.edits.write().await;
        let mut next = consumer();
        next.scope.revision = id(52).into();
        next.scope.from = at(2);
        assert_eq!(
            seed!(&self.inventory, sqlx::query(
            "update place_channels set retired_at='2025-01-01T00:00:02.000000Z' where revision=$1"
        ).bind(id(5))),
            1
        );
        assert_eq!(seed!(&self.inventory, sqlx::query(
            "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
             select place_id,$1,role,source_id,generation,device_id,channel_id,retired_at from place_channels where revision=$2"
        ).bind(id(52)).bind(id(5))), 1);
        self.recorder
            .lock()
            .await
            .register(scope().series, vec![next], Phase::Idle, at(2))
            .await
            .unwrap()
    }
}

pub fn observation(second: i64, value: Option<f64>) -> Observation {
    Observation {
        series: scope().series,
        id: id(1000 + u128::try_from(second).unwrap()).into(),
        observed_at: at(second),
        reading: value.map_or(m::Reading::Unavailable, |v| m::Reading::Available {
            value: m::Finite::new(v).unwrap(),
            quality: m::Quality::Measured,
            target: None,
        }),
    }
}
