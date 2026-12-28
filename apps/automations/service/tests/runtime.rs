//! External client of the versioned rule contract. No browser, equipment
//! adapter, network destination or Host session crosses the owner boundary.

use std::{
    num::NonZeroU64,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use automations_service::{
    Automations, StartError,
    ports::{
        Access, Admin, Admission, Custody, Execution, Feed, FeedId, Generation, Input, Inputs,
        Measurements, Mount, MountGeneration, Notification, Position, Records,
    },
};
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{
        ActionId, Binding, Decision, Destination, DestinationId, DestinationRevision, Error,
        Evaluation, Evidence, Fact, FactId, Machine, Metric, Mode, Operation, Outcome,
        OutcomeOfDelivery, Place, Problem, ReadingCondition, Resource, Rule, RuleId, Rules, Skip,
        Status, Threshold, Trigger,
    },
    host::{
        automation_access_v1::{
            self, AdminHold, Authority, Grant, GrantRevision, Permissions, Profile, RunHold,
            Verifier,
        },
        identity_v1::{Caller, CallerAudience, bind_caller_audience},
    },
    observations::{
        capture_v1::{Eligibility, Required, Requirement, RuleInput},
        measurements_v1::{self as m, MeasurementWriter},
    },
    snapshots_v1::History,
};
use prism3d_observations::Observations;
use tokio::sync::{Notify, OwnedRwLockReadGuard, RwLock};
use uuid::Uuid;

#[path = "runtime/editor.rs"]
mod editor;
#[path = "runtime/events.rs"]
mod events;
#[path = "runtime/images.rs"]
mod images;
#[path = "runtime/readings.rs"]
mod readings;
#[path = "runtime/recovery.rs"]
mod recovery;
use recovery::PendingReply;

const fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
const FIRST: RuleId = RuleId(id(1));
const SECOND: RuleId = RuleId(id(2));
const DESTINATION: Destination = Destination {
    id: DestinationId(id(3)),
    revision: DestinationRevision(id(4)),
};
const JOB: Trigger = Trigger::Job {
    machine: Machine(id(5)),
    outcome: Some(Outcome::Finished),
};
const DRYING: Trigger = Trigger::DryingCompleted {
    place: Place(id(6)),
};

fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(seconds, 0).unwrap()
}
fn history() -> History {
    History {
        installation: id(7).into(),
        timeline: id(8).into(),
    }
}
fn original() -> Mount {
    Mount {
        history: history(),
        generation: MountGeneration(id(41)),
    }
}
fn recovered() -> Mount {
    Mount {
        generation: MountGeneration(id(44)),
        ..original()
    }
}
fn rule(trigger: Trigger) -> Rule {
    Rule {
        trigger,
        condition: None,
        notify: DESTINATION,
        mode: Mode::Enabled,
    }
}
fn gated(trigger: Trigger) -> Rule {
    Rule {
        condition: Some(ReadingCondition {
            resource: Resource::Location(Place(id(6))),
            binding: Binding(id(11)),
            metric: Metric::Watts,
            above: 50.0,
        }),
        ..rule(trigger)
    }
}
fn event(n: u128, evidence: Evidence) -> Fact {
    Fact {
        id: FactId(id(n)),
        at: at(1),
        evidence,
        revision: NonZeroU64::MIN,
    }
}

#[derive(Clone, Copy)]
enum Reply {
    Accept,
    Paused,
    Reject,
    Lost,
    Uncertain,
}

struct Policy {
    hidden: Option<Trigger>,
    destination: Destination,
    capture: Eligibility,
    interrupted: bool,
    purpose: m::ReadPurpose,
    generation: Generation,
    outcome: Reply,
    outage: Option<RuleId>,
}

struct Data {
    audience: CallerAudience,
    grant: Grant,
    verifier: Verifier,
    version: Arc<RwLock<GrantRevision>>,
    policy: Arc<RwLock<Policy>>,
    // Deployment evidence is not part of either owner's restorable image.
    deployment: Arc<RwLock<(Mount, Admission)>>,
    clock: AtomicI64,
    jobs: Mutex<Vec<Fact>>,
    sessions: Mutex<Vec<Fact>>,
    mailbox: Mutex<Vec<(ActionId, Fact)>>,
    sent: Notify,
    reply: PendingReply,
    observations: Observations,
    position: Mutex<u64>,
}

#[derive(Clone)]
struct Host(Arc<Data>);

struct Held(Host, OwnedRwLockReadGuard<Policy>);

impl Permissions for Host {
    fn administer<'a>(&'a self, grant: &'a Grant, caller: &'a Caller) -> Operation<'a, AdminHold> {
        Box::pin(async move {
            self.0.verifier.authorize(grant)?;
            if self.0.audience.evidence::<bool>(caller) != Ok(&true) {
                return Err(Error::Forbidden);
            }
            let version = self.0.version.clone().read_owned().await;
            Ok(AdminHold::from_guard(Profile(id(16)), *version, version))
        })
    }

    fn background<'a>(
        &'a self,
        grant: &'a Grant,
        status: Status,
        saved: Authority,
    ) -> Operation<'a, RunHold> {
        Box::pin(async move {
            self.0.verifier.authorize(grant)?;
            let version = self.0.version.clone().read_owned().await;
            RunHold::verify(status, saved, *version, version)
        })
    }
}

impl Access for Host {
    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (self, &self.0.grant)
    }

    fn custody(&self) -> Result<Custody, Error> {
        let hold = self
            .0
            .deployment
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        Ok(Custody::from_guard(hold.0, hold.1, hold))
    }

    fn admin<'a>(&'a self, _: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async move {
            Ok(
                Box::new(Held(self.clone(), self.0.policy.clone().read_owned().await))
                    as Box<dyn Admin>,
            )
        })
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            let status = hold.status();
            let held = Held(self.clone(), self.0.policy.clone().read_owned().await);
            held.visible(status.rule).await?;
            Ok(Execution {
                inputs: held.inputs(status).await?,
                destination: Box::new(held),
            })
        })
    }

    fn now(&self) -> DateTime<Utc> {
        at(self.0.clock.load(Ordering::SeqCst))
    }
}

impl Admin for Held {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            if self.1.hidden == Some(rule.trigger) {
                Err(Error::Forbidden)
            } else {
                Ok(())
            }
        })
    }

    fn inputs(&self, status: Status) -> Operation<'_, Inputs> {
        Box::pin(async move {
            if status.rule.notify != self.1.destination {
                return Err(Problem::Missing.into());
            }
            if self.1.outage == Some(status.id) {
                return Err(Problem::Unavailable.into());
            }
            let condition = if status.rule.condition.is_some() {
                Some(self.readings(status.id).await)
            } else {
                None
            };
            let data = &self.0.0;
            let (source, records) = match status.rule.trigger {
                Trigger::Job { .. } => (id(9), &data.jobs),
                Trigger::DryingCompleted { .. } => (id(10), &data.sessions),
                Trigger::Reading { .. } => {
                    return Ok(Inputs {
                        trigger: Input::Measurements(self.readings(status.id).await),
                        condition,
                    });
                }
            };
            let facts = records.lock().unwrap().clone();
            Ok(Inputs {
                condition,
                trigger: Input::Records {
                    feed: Feed {
                        source: FeedId(source),
                        timeline: self.1.generation,
                    },
                    tail: Position(facts.len().try_into().unwrap()),
                    port: Box::new(Journal(facts)),
                },
            })
        })
    }
}

struct Journal(Vec<Fact>);
impl Records for Journal {
    fn next(&self, after: Position) -> Operation<'_, Option<(Position, Fact)>> {
        Box::pin(async move {
            Ok(self
                .0
                .get(usize::try_from(after.0).unwrap())
                .map(|fact| (Position(after.0 + 1), *fact)))
        })
    }
}

impl Notification for Held {
    fn send(
        &self,
        action: ActionId,
        fact: Fact,
    ) -> Pin<Box<dyn Future<Output = OutcomeOfDelivery> + Send + '_>> {
        Box::pin(async move {
            if matches!(self.1.outcome, Reply::Reject) {
                return OutcomeOfDelivery::Failed;
            }
            self.0.0.mailbox.lock().unwrap().push((action, fact));
            self.0.0.sent.notify_one();
            if matches!(self.1.outcome, Reply::Paused) {
                self.0.0.reply.wait().await;
            }
            if matches!(self.1.outcome, Reply::Lost) {
                std::future::pending().await
            } else if matches!(self.1.outcome, Reply::Uncertain) {
                OutcomeOfDelivery::Uncertain
            } else {
                OutcomeOfDelivery::Delivered
            }
        })
    }
}

fn binding() -> m::BindingScope {
    m::BindingScope {
        resource: m::Resource::Place(id(6).into()),
        revision: id(11).into(),
        series: m::Series {
            source: id(12).into(),
            generation: id(13).into(),
            device: id(14).into(),
            channel: id(15).into(),
            capability: m::Capability::Power,
        },
        from: at(0),
        until: None,
    }
}

impl Held {
    async fn readings(&self, rule: RuleId) -> Box<Measurements> {
        let scope = binding();
        let (issuer, access) = m::bind_reader(m::ResourceOwner::Filament);
        let reader = self.0.0.observations.reader(access);
        let policy = RuleInput {
            binding: scope,
            requirement: Requirement {
                rule: rule.0.into(),
                detail: Required::EveryReading,
            },
            eligibility: self.1.capture,
            interrupted: self.1.interrupted,
        };
        Box::new(Measurements {
            binding: Arc::new(RwLock::new(())).read_owned().await,
            window: prism3d_contracts::observations::capture_v1::recovery::Window(id(30)),
            tail: m::Cursor {
                scope,
                history: id(7).into(),
                timeline: id(8).into(),
                version: 1,
                position: *self.0.0.position.lock().unwrap(),
            },
            reader: Arc::new(reader),
            grant: issuer.issue(scope, self.1.purpose).unwrap(),
            policy,
        })
    }
}

enum Db {
    Sqlite(PathBuf),
    Postgres(test_support::Postgres),
}

impl Db {
    async fn open(&self, host: &Host, mount: Mount) -> Result<Automations, StartError> {
        let access = Arc::new(host.clone());
        match self {
            Self::Sqlite(path) => Automations::sqlite(path, mount, access).await,
            Self::Postgres(db) => Automations::postgres(&db.url, mount, access).await,
        }
    }
}

struct Workshop {
    root: tempfile::TempDir,
    db: Db,
    host: Host,
    admin: Caller,
    member: Caller,
}

impl Workshop {
    async fn both() -> [Self; 2] {
        [Self::new(false).await, Self::new(true).await]
    }

    async fn new(postgres: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let db = if postgres {
            Db::Postgres(test_support::postgres().await)
        } else {
            Db::Sqlite(root.path().join("rules.db"))
        };
        let (issuer, audience) = bind_caller_audience();
        let observations = Observations::sqlite(&root.path().join("observations.db"), history())
            .await
            .unwrap();
        let series = binding().series;
        observations
            .activate(series.source, None, series.generation)
            .await
            .unwrap();
        let (grant, verifier) = automation_access_v1::bind();
        let policy = Policy {
            hidden: None,
            destination: DESTINATION,
            capture: Eligibility::Sufficient,
            interrupted: false,
            purpose: m::ReadPurpose::Recovery,
            generation: Generation(id(18)),
            outcome: Reply::Accept,
            outage: None,
        };
        let host = Host(Arc::new(Data {
            audience,
            grant,
            verifier,
            version: Arc::new(RwLock::new(GrantRevision(id(17)))),
            observations,
            policy: Arc::new(RwLock::new(policy)),
            deployment: Arc::new(RwLock::new((original(), Admission::Live))),
            clock: AtomicI64::new(0),
            jobs: Mutex::default(),
            sessions: Mutex::default(),
            mailbox: Mutex::default(),
            sent: Notify::new(),
            reply: PendingReply::default(),
            position: Mutex::default(),
        }));
        Self {
            root,
            db,
            host,
            admin: issuer.issue(true),
            member: issuer.issue(false),
        }
    }

    async fn open(&self) -> Automations {
        self.db.open(&self.host, original()).await.unwrap()
    }
    fn data(&self) -> &Data {
        &self.host.0
    }
    fn mails(&self) -> Vec<(ActionId, Fact)> {
        self.data().mailbox.lock().unwrap().clone()
    }
    fn job(&self, fact: Fact) {
        self.data().jobs.lock().unwrap().push(fact);
    }
    fn time(&self, seconds: i64) {
        self.data().clock.store(seconds, Ordering::SeqCst);
    }

    async fn sample(&self, seconds: i64, watts: Option<f64>) {
        let reading = watts.map_or(m::Reading::Unavailable, |watts| m::Reading::Available {
            value: m::Finite::new(watts).unwrap(),
            quality: m::Quality::Measured,
            target: None,
        });
        self.submit(seconds, reading).await;
    }

    async fn submit(&self, seconds: i64, reading: m::Reading) {
        let series = binding().series;
        let (grant, access) = m::bind_producer(series);
        let writer = self.data().observations.writer(access);
        let next = *self.data().position.lock().unwrap() + 1;
        let sample = m::Observation {
            series,
            id: id(next.into()).into(),
            observed_at: at(seconds),
            reading,
        };
        assert_eq!(
            writer.submit(&grant, sample).await,
            Ok(m::WriteOutcome::Committed)
        );
        *self.data().position.lock().unwrap() = next;
        self.time(seconds);
    }
}
