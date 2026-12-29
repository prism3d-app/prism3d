//! One release, three real input paths, an independently controlled clock
//! and a versioned, local-only destination.

use super::*;
use chrono::TimeDelta;
use prism3d::automations::{
    Assignments, Capture, Database as RulesDatabase, Delivery, Deployment, Filament, Installation,
    Machines, NotificationDelivery, References, Registration, Runtime,
};
use prism3d_contracts::{
    automations_v1::{Decision, Evidence, FactId, Machine, Outcome, Skip},
    machines::automation_jobs_v1 as terminal,
    recovery_v1::RecoveryWindow,
    snapshots_v1::Product as ReleaseProduct,
};
use std::{future::pending, num::NonZeroU64};
use tokio::sync::OwnedRwLockReadGuard;

#[path = "conditions.rs"]
mod conditions;
#[path = "delivery.rs"]
mod delivery;
#[path = "outages.rs"]
mod outages;
#[path = "../automation_jobs/records.rs"]
mod records;

const JOB: RuleId = RuleId(id(41));
const DRYING: RuleId = RuleId(id(42));

fn job() -> Rule {
    Rule {
        trigger: Trigger::Job {
            machine: Machine(records::MACHINE),
            outcome: Some(Outcome::Finished),
        },
        ..rule(0)
    }
}

fn drying() -> Rule {
    Rule {
        trigger: Trigger::DryingCompleted {
            place: Place(id(4)),
        },
        ..rule(0)
    }
}

struct Clock(Arc<AtomicI64>);

impl Deployment for Clock {
    fn custody(&self) -> Result<Custody, Error> {
        Ok(Custody::from_guard(mount(), Admission::Live, ()))
    }

    fn now(&self) -> DateTime<Utc> {
        at(self.0.load(Ordering::SeqCst))
    }
}

struct Target {
    current: Destination,
    hide_jobs: bool,
    hidden: Option<Binding>,
}

struct DestinationHold(OwnedRwLockReadGuard<Target>);

impl DestinationHold {
    fn check(&self, status: Status) -> Result<(), Error> {
        if status.rule.notify != self.0.current {
            return Err(Problem::Missing.into());
        }
        Ok(())
    }
}

impl References for DestinationHold {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            if rule.notify.id != self.0.current.id
                || (self.0.hide_jobs && matches!(rule.trigger, Trigger::Job { .. }))
                || rule
                    .condition
                    .is_some_and(|test| Some(test.binding) == self.0.hidden)
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        })
    }

    fn enabled(&self, status: Status) -> Operation<'_, ()> {
        Box::pin(async move { self.check(status) })
    }
}

struct Sender {
    target: Arc<RwLock<Target>>,
    mail: Arc<Mail>,
    binding: Notify,
}

struct SendTo {
    _hold: DestinationHold,
    mail: Bound,
}

impl Notification for SendTo {
    fn send(&self, action: ActionId, fact: Fact) -> automations_service::ports::SendOutcome<'_> {
        self.mail.send(action, fact)
    }
}

impl Delivery for Sender {
    fn admin(&self, _: &AdminHold) -> Result<Box<dyn References>, Error> {
        let hold = self
            .target
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        Ok(Box::new(DestinationHold(hold)))
    }

    fn bind<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Box<dyn Notification>> {
        Box::pin(async move {
            self.binding.notify_one();
            let target = DestinationHold(self.target.clone().read_owned().await);
            target.check(hold.status())?;
            Ok(Box::new(SendTo {
                _hold: target,
                mail: Bound(self.mail.clone()),
            }) as Box<dyn Notification>)
        })
    }
}

struct Site {
    workshop: Workshop,
    machines: common::MachinesDatabase,
    sessions: printer_service::Sessions,
    history: terminal::History,
    changes: filament_service::Changes,
    delivery: Arc<Sender>,
    _capacity: tokio::sync::SemaphorePermit<'static>,
}

impl Site {
    async fn new() -> Self {
        // Five owner databases per site share the disposable PostgreSQL
        // server with the single-feed tests in this binary.
        static SITES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let capacity = SITES.acquire().await.unwrap();
        let workshop = Workshop::new().await;
        let machines = common::MachinesDatabase::new().await;
        let history = records::setup(&machines.pool).await;
        let sessions = printer_service::Sessions::default();
        sessions.synthetic_observer(records::MACHINE, records::BINDING);
        let delivery = Arc::new(Sender {
            target: Arc::new(RwLock::new(Target {
                current: DESTINATION,
                hide_jobs: false,
                hidden: None,
            })),
            mail: workshop.mail.clone(),
            binding: Notify::new(),
        });
        Self {
            workshop,
            machines,
            sessions,
            history,
            changes: filament_service::Changes::default(),
            delivery,
            _capacity: capacity,
        }
    }

    async fn open(&self, release: &Installation) -> Runtime {
        self.open_with(release, |_| {}).await
    }

    async fn open_with(
        &self,
        release: &Installation,
        configure: impl FnOnce(&mut Registration<'_>),
    ) -> Runtime {
        let w = &self.workshop;
        let file = w.path();
        release
            .open(|| {
                let mut registration = Registration {
                    deployment: Arc::new(Clock(w.clock.clone())),
                    identity: w.identity.clone(),
                    host_history: mount().history,
                    mount: mount(),
                    database: match &w.servers {
                        None => RulesDatabase::Sqlite(&file),
                        Some([_, _, db]) => RulesDatabase::Postgres(&db.url),
                    },
                    snapshot: prism3d_snapshots::Config {
                        namespace: id(43).into(),
                        directory: w.files.path().canonicalize().unwrap(),
                        requirements: vec![],
                    },
                    delivery: NotificationDelivery::Supplied(self.delivery.clone()),
                    machines: Some(Machines {
                        database: &self.machines.pool,
                        sessions: &self.sessions,
                        verified: self.history,
                        minimum: RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap(),
                        assignments: None,
                    }),
                    filament: Some(Filament {
                        database: &w.inventory,
                        changes: &self.changes,
                        assignments: Some(Assignments {
                            owner: w.channels(),
                            edits: w.edits.clone(),
                        }),
                    }),
                    capture: Some(Capture {
                        observations: &w.observations,
                        recorder: w.recorder.clone(),
                        history: mount().history,
                    }),
                };
                configure(&mut registration);
                registration
            })
            .await
            .unwrap()
            .unwrap()
    }

    async fn finish_job(&self) {
        let pool = &self.machines.pool;
        records::job(pool, 51, records::MACHINE, records::BINDING).await;
        records::event(pool, 51, "finished", 1).await;
    }

    async fn finish_drying(&self) {
        self.complete(52, 1).await;
    }

    async fn complete(&self, session: u128, second: i64) {
        let rows = seed!(
            &self.workshop.inventory,
            sqlx::query(
                "insert into dryer_sessions
             (id,place_id,started_at,ended_at,active,target_temperature_celsius,target_seconds)
             values ($1,$2,$3,$4,false,55,60)"
            )
            .bind(id(session))
            .bind(id(4))
            .bind(at(second - 1))
            .bind(at(second))
        );
        assert_eq!(rows, 1);
    }
}

#[tokio::test]
async fn one_startup_recovers_all_three_feeds_without_replaying_on_restart() {
    let site = Site::new().await;
    let w = &site.workshop;
    let installation = Installation::new(ReleaseProduct::Workshop);
    let runtime = site.open(&installation).await;
    for (key, trigger) in [(JOB, job()), (DRYING, drying()), (RULE, rule(0))] {
        runtime
            .rules()
            .save(&w.admin, key, None, trigger)
            .await
            .unwrap();
    }
    drop(runtime);
    site.finish_job().await;
    site.finish_drying().await;
    w.sample(1, Some(60.)).await;
    let runtime = site.open(&installation).await;
    for (key, expected) in [
        (JOB, Evidence::Job(Outcome::Finished)),
        (DRYING, Evidence::DryingCompleted),
        (RULE, Evidence::Measured(60.)),
    ] {
        let preview = runtime.rules().preview(&w.other, key).await.unwrap();
        assert_eq!(preview.len(), 1);
        assert_eq!(preview[0].fact.evidence, expected);
        assert_eq!(preview[0].decision, Decision::Notify);
    }
    assert_eq!(w.sent(), []);
    tokio::time::pause();
    test_support::without_auto_advance(runtime.run(async {
        while w.sent().len() < 3 {
            w.mail.started.notified().await;
        }
    }))
    .await
    .unwrap()
    .unwrap();
    tokio::time::resume();
    drop(runtime);
    let mut restarted = site.open(&installation).await;
    restarted.reconcile().await.unwrap();
    assert_eq!(
        restarted.reconcile_receipts(None).await,
        Err(Problem::Unavailable.into())
    );
    for (key, fact) in [(JOB, 51), (DRYING, 52), (RULE, 1001)] {
        let runs = restarted.rules().history(&w.other, key).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].evaluation.fact.id, FactId(id(fact)));
    }
    assert_eq!(w.sent().len(), 3);
}

#[tokio::test]
async fn excluded_domains_and_unavailable_assignments_never_fall_back_to_another_feed() {
    let site = Site::new().await;
    let w = &site.workshop;
    let printers = site
        .open(&Installation::new(ReleaseProduct::Printers))
        .await;
    let api = printers.rules();
    let mut sensor = rule(0);
    let Trigger::Reading { resource, .. } = &mut sensor.trigger else {
        unreachable!()
    };
    *resource = Resource::Printer(Machine(records::MACHINE));
    for (trigger, reason) in [
        (drying(), Problem::Missing),
        (rule(0), Problem::Missing),
        (sensor, Problem::Unavailable),
    ] {
        assert_eq!(
            api.save(&w.admin, RULE, None, trigger).await,
            Err(reason.into())
        );
    }
    assert_eq!(api.list(&w.admin).await.unwrap(), []);
    drop(printers);
    let filament = site
        .open(&Installation::new(ReleaseProduct::Filament))
        .await;
    assert_eq!(
        filament.rules().save(&w.admin, JOB, None, job()).await,
        Err(Problem::Missing.into())
    );
    filament
        .rules()
        .save(&w.admin, RULE, None, rule(1))
        .await
        .unwrap();
    w.sample(1, Some(60.)).await;
    assert_eq!(filament.reconcile().await, Ok(Some(at(2))));
    w.sample(2, None).await;
    assert_eq!(filament.reconcile().await, Ok(None));
    let runs = filament.rules().history(&w.admin, RULE).await.unwrap();
    assert_eq!(runs[0].evaluation.decision, Decision::Skip(Skip::Waiting));
    assert_eq!(runs[1].evaluation.since, None);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn cancelling_a_slow_send_releases_the_exact_target_without_retrying_or_transferring_it() {
    let site = Site::new().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, JOB, None, job()).await.unwrap();
    site.finish_job().await;
    w.mail.pause.store(true, Ordering::SeqCst);
    let mut worker = Box::pin(runtime.run(pending()));
    tokio::select! {
        result = &mut worker => panic!("worker failed: {result:?}"),
        () = w.mail.started.notified() => (),
        () = tokio::time::sleep(Duration::from_secs(15)) => panic!("no delivery"),
    }
    assert_eq!(runtime.run(pending()).await, Err(Error::Conflict));
    assert!(site.delivery.target.try_write().is_err());
    drop(worker);
    w.mail.pause.store(false, Ordering::SeqCst);
    let runs = api.history(&w.other, JOB).await.unwrap();
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    site.delivery.target.try_write().unwrap().current.revision = DestinationRevision(id(55));
    assert_eq!(
        api.preview(&w.admin, JOB).await,
        Err(Problem::Missing.into())
    );
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

#[tokio::test]
async fn a_new_trigger_does_not_authorize_disclosure_of_a_restricted_previous_resource() {
    let site = Site::new().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    let first = api.save(&w.admin, JOB, None, job()).await.unwrap();
    site.finish_job().await;
    runtime.reconcile().await.unwrap();
    let next = api
        .save(&w.admin, JOB, Some(first.revision), drying())
        .await
        .unwrap();
    site.delivery.target.write().await.hide_jobs = true;
    assert_eq!(api.list(&w.other).await, Ok(vec![next]));
    assert_eq!(api.history(&w.other, JOB).await, Err(Error::Forbidden));
}

#[tokio::test]
async fn a_cancelled_check_cannot_outlive_the_owners_holds_or_a_revocation() {
    let site = Site::new().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.sample(1, Some(68.)).await;
    // Stop after the binding check, before the intent can be committed.
    let destination = site.delivery.target.write().await;
    let mut sweep = Box::pin(runtime.reconcile());
    tokio::select! {
        result = &mut sweep => panic!("escaped the destination check: {result:?}"),
        () = site.delivery.binding.notified() => (),
    }
    assert!(w.edits.try_write().is_err());
    let mut revoke = Box::pin(prism3d::permissions::change(
        &w.people,
        &w.other_headers,
        w.enabler,
        0,
        prism3d::permissions::Grant::Suspended,
    ));
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::select! {
            result = &mut revoke => panic!("revoked under a pending check: {result:?}"),
            () = async {
                while !w.people.grant_fences.change_pending(w.enabler) {
                    tokio::task::yield_now().await;
                }
            } => (),
        }
    })
    .await
    .unwrap();
    drop(sweep);
    assert!(w.edits.try_write().is_ok());
    revoke.await.unwrap();
    drop(destination);
    runtime.reconcile().await.unwrap();
    assert_eq!(api.preview(&w.admin, RULE).await, Err(Error::Forbidden));
    assert_eq!(api.history(&w.admin, RULE).await, Err(Error::Forbidden));
    assert_eq!(api.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(
        api.list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Revoked)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_live_observation_wakes_a_caught_up_worker_before_any_timer() {
    let site = Site::new().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Filament))
        .await;
    runtime
        .rules()
        .save(&w.admin, RULE, None, rule(0))
        .await
        .unwrap();
    tokio::time::pause();
    test_support::without_auto_advance(async {
        let mut worker = Box::pin(runtime.run(pending()));
        // Wait until the initial read lease is released. A new sample now
        // needs a fresh sweep; the startup page cannot contain it.
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            () = site.delivery.binding.notified() => (),
        }
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            edit = w.edits.write() => drop(edit),
        }
        w.sample(1, Some(80.)).await;
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            () = w.mail.started.notified() => (),
        }
    })
    .await
    .unwrap();
    tokio::time::resume();
    assert_eq!(w.sent().len(), 1);
    assert_eq!(w.sent()[0].id, FactId(id(1001)));
}

#[tokio::test]
async fn restart_rechecks_a_persisted_deadline_before_the_periodic_fallback() {
    let site = Site::new().await;
    let w = &site.workshop;
    let installation = Installation::new(ReleaseProduct::Filament);
    let runtime = site.open(&installation).await;
    runtime
        .rules()
        .save(&w.admin, RULE, None, rule(1))
        .await
        .unwrap();
    w.sample(1, Some(60.)).await;
    assert_eq!(runtime.reconcile().await, Ok(Some(at(2))));
    site.delivery.binding.notified().await;
    drop(runtime);
    let runtime = site.open(&installation).await;
    tokio::time::pause();
    test_support::without_auto_advance(async {
        let mut worker = Box::pin(runtime.run(pending()));
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            () = site.delivery.binding.notified() => (),
        }
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            mut dest = site.delivery.target.write() => dest.current.revision = DestinationRevision(id(60)),
        }
        w.clock.store(2, Ordering::SeqCst);
        tokio::time::advance(Duration::from_millis(1_001)).await;
        tokio::select! {
            result = &mut worker => panic!("worker exited: {result:?}"),
            () = async {
                while runtime.rules().list(&w.other).await.unwrap()[0].problem.is_none() {
                    tokio::task::yield_now().await;
                }
            } => (),
        }
    }).await.unwrap();
    tokio::time::resume();
    let status = runtime.rules().list(&w.admin).await.unwrap()[0];
    assert_eq!(status.problem, Some(Problem::Missing));
    assert_eq!(status.deadline, None);
    assert_eq!(w.sent(), []);
}
