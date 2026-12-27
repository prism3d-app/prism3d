//! A release client with real Host, Machines and Automations owners. No
//! listener, printer session, external provider or delivery transport.

#[path = "automation_jobs/cancellation.rs"]
mod cancellation;
mod common;

use std::{
    num::NonZeroU64,
    pin::Pin,
    sync::{Arc, Mutex},
};

use automations_service::{
    Automations, jobs,
    ports::{
        Access, Admin, Admission, Custody, Execution, Input, Mount, MountGeneration, Notification,
    },
};
use axum::http::{HeaderMap, header};
use chrono::{DateTime, TimeDelta, Utc};
use printer_service::{
    AutomationJobs, Sessions,
    database::{Engine, query_pool},
};
use prism3d::permissions;
use prism3d_contracts::{
    automations_v1::{
        ActionId, Decision, Destination, DestinationId, DestinationRevision, Error, Evidence, Fact,
        FactId, Machine, Mode, Operation, Outcome, OutcomeOfDelivery, Problem, Rule, RuleId, Rules,
        Skip, Status, Trigger,
    },
    host::{
        automation_access_v1::{self, AdminHold, Grant, Permissions, RunHold},
        identity_v1::Caller,
    },
    machines::automation_jobs_v1 as terminal,
    recovery_v1::RecoveryWindow,
    snapshots_v1::History,
};
use prism3d_host::{LocalAutomationPermissions, LocalIdentity};
use prism3d_identity::{Host, Product};
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

const MACHINE: Uuid = Uuid::from_u128(1);
const BINDING: Uuid = Uuid::from_u128(2);
const ID: RuleId = RuleId(Uuid::from_u128(3));
const RULE: Rule = Rule {
    mode: Mode::Enabled,
    trigger: Trigger::Job {
        machine: Machine(MACHINE),
        outcome: Some(Outcome::Finished),
    },
    notify: Destination {
        id: DestinationId(Uuid::from_u128(4)),
        revision: DestinationRevision(Uuid::from_u128(5)),
    },
};

fn mount() -> Mount {
    Mount {
        history: History {
            installation: Uuid::from_u128(6).into(),
            timeline: Uuid::from_u128(7).into(),
        },
        generation: MountGeneration(Uuid::from_u128(8)),
    }
}

#[derive(Clone, Default)]
struct Mail {
    sent: Arc<Mutex<Vec<Fact>>>,
    stalled: Option<Arc<tokio::sync::Notify>>,
}

impl Notification for Mail {
    fn send(
        &self,
        _: ActionId,
        fact: Fact,
    ) -> Pin<Box<dyn Future<Output = OutcomeOfDelivery> + Send + '_>> {
        Box::pin(async move {
            self.sent.lock().unwrap().push(fact);
            if let Some(entered) = &self.stalled {
                entered.notify_one();
                std::future::pending::<()>().await;
            }
            OutcomeOfDelivery::Delivered
        })
    }
}

struct Interactive(jobs::Administration);

fn destination(rule: Rule) -> Result<(), Error> {
    if rule.notify != RULE.notify {
        return Err(Problem::Missing.into());
    }
    Ok(())
}

impl Admin for Interactive {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            destination(rule)?;
            self.0.visible(rule)
        })
    }

    fn input(&self, status: Status) -> Operation<'_, Input> {
        Box::pin(async move {
            destination(status.rule)?;
            self.0.input(status).await
        })
    }
}

struct Release {
    host: LocalAutomationPermissions,
    grant: Grant,
    jobs: jobs::Jobs,
    mail: Mail,
}

impl Access for Release {
    fn custody(&self) -> Result<Custody, Error> {
        Ok(Custody::from_guard(mount(), Admission::Live, ()))
    }

    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (&self.host, &self.grant)
    }

    fn admin<'a>(&'a self, hold: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async move { Ok(Box::new(Interactive(self.jobs.admin(hold)?)) as Box<dyn Admin>) })
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            destination(hold.status().rule)?;
            Ok(Execution {
                input: self.jobs.execution(hold).await?,
                destination: Box::new(self.mail.clone()),
            })
        })
    }

    fn now(&self) -> DateTime<Utc> {
        DateTime::UNIX_EPOCH
    }
}

enum RulesStore {
    Sqlite(tempfile::TempDir),
    Postgres(test_support::Postgres),
}

struct Workshop {
    db: common::Database,
    sessions: Sessions,
    host: Host,
    identity: LocalIdentity,
    caller: Caller,
    enabler: Uuid,
    machines: terminal::History,
    rules: RulesStore,
    mail: Mail,
}

fn headers(cookie: String) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, cookie.parse().unwrap());
    headers
}

impl Workshop {
    async fn new() -> Self {
        let db = common::database().await;
        let provider = common::test_provider();
        let session = common::admin_cookie(&db.host_pool, provider.id).await;
        let host = Host {
            product: Product::Prism3D,
            pool: db.host_store(),
            grant_fences: Default::default(),
            session_key: Arc::new(*common::session_key()),
            public_url: "http://localhost".into(),
            providers: Arc::new(vec![provider]),
            http: reqwest::Client::new(),
            web_index: None,
        };
        let identity = LocalIdentity::new(host.clone());
        let (caller, profile) = identity
            .verified_session(&headers(session))
            .await
            .unwrap()
            .unwrap();
        let printer = Query::insert()
            .into_table("printers")
            .columns([
                "id",
                "name",
                "connection_revision",
                "address",
                "access_token",
            ])
            .values_panic([
                MACHINE.into(),
                "Printer".into(),
                BINDING.into(),
                "invalid.test".into(),
                "fixture".into(),
            ])
            .take();
        query_pool!(&db.pool, printer, query_with, execute).unwrap();
        // Record the independent fixture expectation once, not on reopen.
        let history = Query::select()
            .columns(["source", "generation"])
            .from("machines_print_stream")
            .take();
        let (source, generation): (Uuid, Uuid) =
            query_pool!(&db.pool, history, query_as_with, fetch_one).unwrap();
        let rules = match db.pool.engine() {
            Engine::Sqlite => RulesStore::Sqlite(tempfile::tempdir().unwrap()),
            Engine::Postgres => RulesStore::Postgres(test_support::postgres().await),
        };
        let sessions = Sessions::default();
        sessions.synthetic_observer(MACHINE, BINDING);
        Self {
            db,
            sessions,
            host,
            identity,
            caller,
            enabler: profile.into(),
            rules,
            machines: terminal::History {
                source: source.into(),
                generation: generation.into(),
            },
            mail: Mail::default(),
        }
    }

    async fn open(&self) -> Automations {
        let (grant, verifier) = automation_access_v1::bind();
        let host =
            LocalAutomationPermissions::new(self.identity.clone(), verifier, mount().history)
                .unwrap();
        let (read, verify) = terminal::bind();
        let minimum =
            RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::new(32).unwrap()).unwrap();
        let owner = AutomationJobs::new(
            self.db.pool.clone(),
            &self.sessions,
            verify,
            self.machines,
            minimum,
        );
        // Deliberately disconnect the hint source. Startup and successive
        // sweeps must find all commits without it.
        drop(owner.subscribe(&read).unwrap());
        let access = Arc::new(Release {
            host,
            grant,
            jobs: jobs::Jobs::new(Arc::new(owner), read),
            mail: self.mail.clone(),
        });
        match &self.rules {
            RulesStore::Sqlite(dir) => {
                Automations::sqlite(&dir.path().join("rules.db"), mount(), access).await
            }
            RulesStore::Postgres(db) => Automations::postgres(&db.url, mount(), access).await,
        }
        .unwrap()
    }

    async fn job(&self, id: u128, machine: Uuid, binding: Uuid) {
        let job = Query::insert()
            .into_table("jobs")
            .columns([
                "id",
                "observed_printer_id",
                "observed_binding",
                "ended_at",
                "name",
            ])
            .values_panic([
                Uuid::from_u128(id).into(),
                machine.into(),
                binding.into(),
                DateTime::UNIX_EPOCH.into(),
                "private.gcode".into(),
            ])
            .take();
        query_pool!(&self.db.pool, job, query_with, execute).unwrap();
    }

    async fn event(&self, id: u128, kind: &str, seconds: i64) {
        let event = Query::insert()
            .into_table("job_events")
            .columns(["id", "job_id", "kind", "occurred_at"])
            .values_panic([
                Uuid::new_v4().into(),
                Uuid::from_u128(id).into(),
                kind.into(),
                DateTime::from_timestamp(seconds, 0).unwrap().into(),
            ])
            .take();
        query_pool!(&self.db.pool, event, query_with, execute).unwrap();
    }

    async fn stopped(&self, owner: &Automations, reason: Problem) {
        owner.reconcile().await.unwrap();
        assert_eq!(
            owner.list(&self.caller).await.unwrap()[0].problem,
            Some(reason)
        );
        assert_eq!(owner.history(&self.caller, ID).await.unwrap(), []);
        assert_eq!(*self.mail.sent.lock().unwrap(), []);
    }
}

#[tokio::test]
async fn only_the_new_matching_commit_notifies_across_restarts_replays_and_corrections() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    w.job(10, MACHINE, BINDING).await;
    w.event(10, "finished", 80).await;
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    drop(owner);
    w.job(11, Uuid::from_u128(101), BINDING).await;
    w.job(12, MACHINE, Uuid::from_u128(102)).await;
    w.event(11, "finished", 70).await;
    w.event(12, "finished", 60).await;
    w.job(13, MACHINE, BINDING).await;
    w.job(14, MACHINE, BINDING).await;
    w.event(13, "started", 50).await;
    w.event(13, "finished", 40).await;
    w.event(13, "finished", 40).await;
    w.event(14, "stopped", 30).await;
    w.event(14, "finished", 20).await;
    w.event(13, "failed", 10).await;
    let owner = w.open().await;
    let expected = Fact {
        id: FactId(Uuid::from_u128(13)),
        revision: NonZeroU64::MIN,
        at: DateTime::from_timestamp(40, 0).unwrap(),
        evidence: Evidence::Job(Outcome::Finished),
    };
    let preview = owner.preview(&w.caller, ID).await.unwrap();
    assert_eq!(preview[0].fact, expected);
    assert_eq!(preview[0].decision, Decision::Notify);
    assert_eq!(*w.mail.sent.lock().unwrap(), []);
    owner.reconcile().await.unwrap();
    drop(owner);
    let owner = w.open().await;
    for _ in 0..5 {
        owner.reconcile().await.unwrap();
    }
    let runs = owner.history(&w.caller, ID).await.unwrap();
    let actual: Vec<_> = runs
        .iter()
        .map(|run| {
            let fact = run.evaluation.fact;
            (
                fact.id.0.as_u128(),
                fact.revision.get(),
                fact.evidence,
                run.evaluation.decision,
            )
        })
        .collect();
    assert_eq!(
        actual,
        [
            (13, 1, Evidence::Job(Outcome::Finished), Decision::Notify),
            (
                14,
                1,
                Evidence::Job(Outcome::Stopped),
                Decision::Skip(Skip::ConditionFalse)
            ),
            (
                14,
                2,
                Evidence::Job(Outcome::Finished),
                Decision::Skip(Skip::Correction)
            ),
            (
                13,
                2,
                Evidence::Job(Outcome::Failed),
                Decision::Skip(Skip::Correction)
            ),
        ]
    );
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(*w.mail.sent.lock().unwrap(), [expected]);
}

#[tokio::test]
async fn a_replacement_at_the_same_position_cannot_inherit_a_rule() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    let mut missing = RULE;
    missing.trigger = Trigger::Job {
        machine: Machine(Uuid::from_u128(22)),
        outcome: None,
    };
    assert_eq!(
        owner.save(&w.caller, ID, None, missing).await,
        Err(Problem::Missing.into())
    );
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    let replacement = Uuid::from_u128(23);
    let edit = Query::update()
        .table("printers")
        .value("connection_revision", replacement)
        .and_where(Expr::col("id").eq(MACHINE))
        .take();
    query_pool!(&w.db.pool, edit, query_with, execute).unwrap();
    w.sessions.synthetic_observer(MACHINE, replacement);
    w.job(24, MACHINE, replacement).await;
    w.event(24, "finished", 1).await;
    assert_eq!(owner.preview(&w.caller, ID).await, Err(Problem::Gap.into()));
    w.stopped(&owner, Problem::Gap).await;
}

#[tokio::test]
async fn a_saved_binding_needs_its_own_observer_before_enable_and_each_attempt() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    w.sessions.synthetic_observer(MACHINE, Uuid::from_u128(99));
    let unavailable = Error::Dependency(Problem::Unavailable);
    assert_eq!(
        owner.save(&w.caller, ID, None, RULE).await,
        Err(unavailable)
    );
    w.sessions.stop(MACHINE);
    assert_eq!(
        owner.save(&w.caller, ID, None, RULE).await,
        Err(unavailable)
    );
    assert_eq!(owner.list(&w.caller).await.unwrap(), []);
    // Registered but offline is enough: this port never probes the printer.
    w.sessions.synthetic_observer(MACHINE, BINDING);
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    w.job(32, MACHINE, BINDING).await;
    w.event(32, "finished", 1).await;
    w.sessions.stop(MACHINE);
    assert_eq!(owner.preview(&w.caller, ID).await, Err(unavailable));
    w.stopped(&owner, Problem::Unavailable).await;
    w.sessions.synthetic_observer(MACHINE, BINDING);
    owner.reconcile().await.unwrap();
    assert_eq!(owner.list(&w.caller).await.unwrap()[0].problem, None);
    let sent = w.mail.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].id, FactId(Uuid::from_u128(32)));
}

#[tokio::test]
async fn an_expired_checkpoint_stops_the_rule_before_any_later_match() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    for id in [25, 26] {
        w.job(id, MACHINE, BINDING).await;
        w.event(id, "finished", 1).await;
    }
    let expire = Query::update()
        .table("machine_job_streams")
        .value("floor", 1)
        .take();
    query_pool!(&w.db.pool, expire, query_with, execute).unwrap();
    w.stopped(&owner, Problem::Gap).await;
}

#[tokio::test]
async fn a_different_admin_cannot_replace_the_revoked_enabler_on_restart() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    drop(owner);
    let admin = headers(common::admin_cookie(&w.db.host_pool, common::test_provider().id).await);
    permissions::change(&w.host, &admin, w.enabler, 0, permissions::Grant::Suspended)
        .await
        .unwrap();
    w.job(27, MACHINE, BINDING).await;
    w.event(27, "finished", 1).await;
    let owner = w.open().await;
    owner.reconcile().await.unwrap();
    let (other, _) = w.identity.verified_session(&admin).await.unwrap().unwrap();
    assert_eq!(
        owner.list(&other).await.unwrap()[0].problem,
        Some(Problem::Revoked)
    );
    assert_eq!(owner.history(&w.caller, ID).await, Err(Error::Forbidden));
    assert_eq!(owner.history(&other, ID).await.unwrap(), []);
    assert_eq!(*w.mail.sent.lock().unwrap(), []);
}
