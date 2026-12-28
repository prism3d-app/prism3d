//! Release wiring over three disposable stores. Only deployment custody and
//! the notification destination are fixtures; there is no device or sender.

mod common;

use std::{
    num::NonZeroU64,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use automations_service::{
    Automations, drying,
    ports::{
        Access, Admin, Admission, Custody, Execution, Inputs, Mount, MountGeneration, Notification,
    },
};
use axum::http::{HeaderMap, header::COOKIE};
use chrono::{DateTime, Utc};
use filament_service::{Database, completions::Feed};
use prism3d::permissions;
use prism3d_contracts::{
    automations_v1::{
        ActionId, Decision, Destination, DestinationId, DestinationRevision, Error, Evidence, Fact,
        FactId, Mode, Operation, OutcomeOfDelivery, Place, Problem, Rule, RuleId, Rules, Skip,
        Status, Trigger,
    },
    filament::completions_v1,
    host::{
        automation_access_v1::{self, AdminHold, Grant, Permissions, RunHold},
        identity_v1::Caller,
    },
    snapshots_v1::History,
};
use prism3d_host::LocalAutomationPermissions;
use prism3d_host::LocalIdentity;
use prism3d_identity::{Host, Product};
use tokio::sync::Notify;
use uuid::Uuid;

const ACTIVE: RuleId = RuleId(Uuid::from_u128(1));
const OTHER: RuleId = RuleId(Uuid::from_u128(2));
const SESSION: Uuid = Uuid::from_u128(3);
const SECOND: Uuid = Uuid::from_u128(4);
const DESTINATION: Destination = Destination {
    id: DestinationId(Uuid::from_u128(5)),
    revision: DestinationRevision(Uuid::from_u128(6)),
};

fn mount() -> Mount {
    Mount {
        history: History {
            installation: Uuid::from_u128(7).into(),
            timeline: Uuid::from_u128(8).into(),
        },
        generation: MountGeneration(Uuid::from_u128(9)),
    }
}

fn rule(place: Uuid) -> Rule {
    Rule {
        condition: None,
        mode: Mode::Enabled,
        trigger: Trigger::DryingCompleted {
            place: Place(place),
        },
        notify: DESTINATION,
    }
}

fn expected(id: Uuid) -> Fact {
    Fact {
        id: FactId(id),
        revision: NonZeroU64::MIN,
        at: "2026-01-01T00:30:00Z".parse().unwrap(),
        evidence: Evidence::DryingCompleted,
    }
}

#[derive(Default)]
struct Mail {
    notifications: Mutex<Vec<(RuleId, Fact)>>,
    sent: Notify,
    settled: Notify,
    lose_reply: Mutex<Option<FactId>>,
}

struct Delivery(RuleId, Arc<Mail>);

impl Notification for Delivery {
    fn send(
        &self,
        _: ActionId,
        fact: Fact,
    ) -> Pin<Box<dyn Future<Output = OutcomeOfDelivery> + Send + '_>> {
        Box::pin(async move {
            self.1.notifications.lock().unwrap().push((self.0, fact));
            self.1.sent.notify_one();
            if *self.1.lose_reply.lock().unwrap() == Some(fact.id) {
                std::future::pending::<()>().await;
            }
            OutcomeOfDelivery::Delivered
        })
    }
}

struct Request(drying::Administration);

impl Admin for Request {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            if rule.notify != DESTINATION {
                return Err(Error::Forbidden);
            }
            self.0.visible(rule)
        })
    }

    fn inputs(&self, status: Status) -> Operation<'_, Inputs> {
        Box::pin(async move {
            self.visible(status.rule).await?;
            Ok(Inputs {
                trigger: self.0.input(status).await?,
                condition: None,
            })
        })
    }
}

struct Release {
    host: LocalAutomationPermissions,
    grant: Grant,
    drying: drying::Drying,
    mail: Arc<Mail>,
}

impl Access for Release {
    fn custody(&self) -> Result<Custody, Error> {
        Ok(Custody::from_guard(mount(), Admission::Live, ()))
    }

    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (&self.host, &self.grant)
    }

    fn admin<'a>(&'a self, hold: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async move { Ok(Box::new(Request(self.drying.admin(hold)?)) as Box<dyn Admin>) })
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            let status = hold.status();
            if status.rule.notify != DESTINATION {
                return Err(Error::Forbidden);
            }
            Ok(Execution {
                inputs: Inputs {
                    trigger: self.drying.execution(hold).await?,
                    condition: None,
                },
                destination: Box::new(Delivery(status.id, self.mail.clone())),
            })
        })
    }

    fn now(&self) -> DateTime<Utc> {
        // The worker samples the clock again after settlement, just before
        // arming its fallback. Do not advance while the commit is pending.
        if !self.mail.notifications.lock().unwrap().is_empty() {
            self.mail.settled.notify_one();
        }
        "2026-01-02T00:00:00Z".parse().unwrap()
    }
}

struct Workshop {
    host_db: test_support::Postgres,
    host: Host,
    identity: LocalIdentity,
    admin: Caller,
    headers: HeaderMap,
    files: tempfile::TempDir,
    servers: Option<[test_support::Postgres; 2]>,
    inventory: Database,
    mail: Arc<Mail>,
    place: Uuid,
}

impl Workshop {
    async fn new() -> Self {
        let host_db = test_support::host_database().await;
        let provider = common::test_provider();
        let cookie = common::admin_cookie(&host_db.pool, provider.id).await;
        let host = Host {
            product: Product::Prism3D,
            pool: host_db.pool.clone().into(),
            grant_fences: Default::default(),
            session_key: Arc::new(*common::session_key()),
            public_url: "https://workshop.example".into(),
            providers: Arc::new(vec![provider]),
            http: reqwest::Client::new(),
            web_index: None,
            login_index: None,
        };
        let identity = LocalIdentity::new(host.clone());
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, cookie.parse().unwrap());
        let (admin, _) = identity.verified_session(&headers).await.unwrap().unwrap();
        let files = tempfile::tempdir().unwrap();
        let servers = match common::machines::selected_engine() {
            printer_service::database::Engine::Sqlite => None,
            printer_service::database::Engine::Postgres => Some([
                test_support::postgres().await,
                test_support::postgres().await,
            ]),
        };
        let url = servers.as_ref().map(|db| db[0].url.as_str());
        let inventory = Database::connect(url, &files.path().join("inventory.db"))
            .await
            .unwrap();
        inventory.migrate().await.unwrap();
        let site = Self {
            host_db,
            host,
            identity,
            admin,
            headers,
            files,
            servers,
            inventory,
            mail: Arc::default(),
            place: Uuid::new_v4(),
        };
        site.write(
            "insert into places (id,code,kind,name) values ($1,'DRY','dryer','Fixture')",
            site.place,
        )
        .await;
        site
    }

    async fn open(&self) -> Automations {
        let (grant, verifier) = automation_access_v1::bind();
        let (access, check) = completions_v1::bind();
        let feed = Arc::new(Feed::new(self.inventory.clone(), check));
        let release = Arc::new(Release {
            host: LocalAutomationPermissions::new(self.identity.clone(), verifier, mount().history)
                .unwrap(),
            grant,
            drying: drying::Drying::new(feed, access),
            mail: self.mail.clone(),
        });
        match &self.servers {
            Some([_, db]) => Automations::postgres(&db.url, mount(), release).await,
            None => {
                Automations::sqlite(&self.files.path().join("rules.db"), mount(), release).await
            }
        }
        .unwrap()
    }

    async fn write(&self, sql: &'static str, id: Uuid) {
        let rows = match &self.inventory {
            Database::Postgres(db) => sqlx::query(sql)
                .bind(id)
                .execute(db)
                .await
                .unwrap()
                .rows_affected(),
            Database::Sqlite(db) => sqlx::query(sql)
                .bind(id)
                .execute(db)
                .await
                .unwrap()
                .rows_affected(),
        };
        assert_eq!(rows, 1);
    }

    async fn start(&self, id: Uuid) {
        self.write(
            "insert into dryer_sessions
             (id,place_id,started_at,active,target_temperature_celsius,target_seconds)
             select $1,id,'2026-01-01T00:00:00.000000Z',true,55,60 from places where code='DRY'",
            id,
        )
        .await;
    }

    async fn finish(&self, id: Uuid) {
        self.write(
            "update dryer_sessions set active=false, ended_at='2026-01-01T00:30:00.000000Z'
                    where id=$1",
            id,
        )
        .await;
    }

    fn sent(&self) -> Vec<(RuleId, Fact)> {
        self.mail.notifications.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn enabling_skips_the_prefix_and_restarts_never_send_for_active_sessions_or_corrections() {
    let site = Workshop::new().await;
    site.start(SESSION).await;
    site.finish(SESSION).await;
    let owner = site.open().await;
    let saved = owner
        .save(&site.admin, ACTIVE, None, rule(site.place))
        .await
        .unwrap();
    site.start(SECOND).await;
    owner.reconcile().await.unwrap();
    assert_eq!(owner.history(&site.admin, ACTIVE).await.unwrap(), []);
    assert_eq!(site.sent(), []);
    site.finish(SECOND).await;
    for _ in 0..2 {
        let page = owner.preview(&site.admin, ACTIVE).await.unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].fact, expected(SECOND));
        assert_eq!(page[0].decision, Decision::Notify);
    }
    assert_eq!(site.sent(), []);
    drop(owner);
    let owner = site.open().await;
    owner.reconcile().await.unwrap();
    assert_eq!(site.sent(), [(ACTIVE, expected(SECOND))]);
    site.write(
        "update dryer_sessions set ended_at='2026-01-01T00:25:00.000000Z' where id=$1",
        SECOND,
    )
    .await;
    owner.reconcile().await.unwrap();
    drop(owner);
    let owner = site.open().await;
    owner.reconcile().await.unwrap();
    let history = owner.history(&site.admin, ACTIVE).await.unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(
        history[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(
        history[1].evaluation.decision,
        Decision::Skip(Skip::Correction)
    );
    assert_eq!(
        history[1].evaluation.fact,
        Fact {
            at: "2026-01-01T00:25:00Z".parse().unwrap(),
            revision: NonZeroU64::new(2).unwrap(),
            ..expected(SECOND)
        }
    );
    assert_eq!(history[1].delivery, None);
    site.write(
        "update dryer_sessions set ended_at='2026-01-01T00:20:00.000000Z' where id=$1",
        SESSION,
    )
    .await;
    owner
        .save(&site.admin, ACTIVE, Some(saved.revision), rule(site.place))
        .await
        .unwrap();
    assert_eq!(owner.preview(&site.admin, ACTIVE).await.unwrap(), []);
    assert_eq!(site.sent(), [(ACTIVE, expected(SECOND))]);
}

#[tokio::test]
async fn a_lost_hint_is_recovered_periodically_and_a_cancelled_send_is_not_retried() {
    let site = Workshop::new().await;
    let owner = site.open().await;
    owner
        .save(&site.admin, ACTIVE, None, rule(site.place))
        .await
        .unwrap();
    let (_silent, hints) = tokio::sync::watch::channel(());
    *site.mail.lose_reply.lock().unwrap() = Some(FactId(SECOND));
    site.start(SESSION).await;
    site.finish(SESSION).await;
    tokio::time::pause();
    test_support::without_auto_advance(async {
        let mut worker = Box::pin(owner.run(hints));
        tokio::select! {
            outcome = &mut worker => panic!("worker exited: {outcome:?}"),
            () = site.mail.settled.notified() => {},
        }
        site.mail.sent.notified().await;
        site.start(SECOND).await;
        site.finish(SECOND).await;
        // Tokio rounds deadlines up to its next millisecond tick.
        tokio::time::advance(Duration::from_millis(2_001)).await;
        tokio::select! {
            outcome = &mut worker => panic!("worker exited: {outcome:?}"),
            () = site.mail.sent.notified() => {},
        }
    })
    .await
    .unwrap();
    tokio::time::resume();
    let history = owner.history(&site.admin, ACTIVE).await.unwrap();
    assert_eq!(
        history[1].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    // No dropped future should retain the rule or Host locks.
    owner.reconcile().await.unwrap();
    drop(owner);
    let owner = site.open().await;
    owner.reconcile().await.unwrap();
    assert_eq!(
        site.sent(),
        [(ACTIVE, expected(SESSION)), (ACTIVE, expected(SECOND))]
    );
}

#[tokio::test]
async fn a_store_outage_resumes_at_the_saved_position_but_restore_requires_review() {
    let site = Workshop::new().await;
    let owner = site.open().await;
    owner
        .save(&site.admin, ACTIVE, None, rule(site.place))
        .await
        .unwrap();
    site.start(SESSION).await;
    site.finish(SESSION).await;
    let rename = async |sql: &'static str| match &site.inventory {
        Database::Postgres(db) => {
            sqlx::query(sql).execute(db).await.unwrap();
        }
        Database::Sqlite(db) => {
            sqlx::query(sql).execute(db).await.unwrap();
        }
    };
    rename("alter table dryer_completions rename to unavailable").await;
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&site.admin).await.unwrap()[0].problem,
        Some(Problem::Unavailable)
    );
    assert_eq!(site.sent(), []);
    rename("alter table unavailable rename to dryer_completions").await;
    owner.reconcile().await.unwrap();
    assert_eq!(site.sent(), [(ACTIVE, expected(SESSION))]);
    drop(owner);
    filament_service::inventory::fence_divergent_restore(&site.inventory)
        .await
        .unwrap();
    site.start(SECOND).await;
    site.finish(SECOND).await;
    let owner = site.open().await;
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&site.admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(site.sent(), [(ACTIVE, expected(SESSION))]);
}

#[tokio::test]
async fn a_revoked_enabler_cannot_inherit_another_admins_permission_to_notify() {
    let site = Workshop::new().await;
    let cookie = common::admin_cookie(&site.host_db.pool, common::test_provider().id).await;
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, cookie.parse().unwrap());
    let (caller, profile) = site
        .identity
        .verified_session(&headers)
        .await
        .unwrap()
        .unwrap();
    let owner = site.open().await;
    owner
        .save(&caller, OTHER, None, rule(site.place))
        .await
        .unwrap();
    owner
        .save(&site.admin, ACTIVE, None, rule(site.place))
        .await
        .unwrap();
    permissions::change(
        &site.host,
        &site.headers,
        profile.into(),
        0,
        permissions::Grant::Suspended,
    )
    .await
    .unwrap();
    site.start(SESSION).await;
    site.finish(SESSION).await;
    owner.reconcile().await.unwrap();
    assert_eq!(site.sent(), [(ACTIVE, expected(SESSION))]);
    let states = owner.list(&site.admin).await.unwrap();
    assert_eq!(
        states.iter().find(|s| s.id == OTHER).unwrap().problem,
        Some(Problem::Revoked)
    );
    assert_eq!(owner.preview(&caller, OTHER).await, Err(Error::Forbidden));
}

#[tokio::test]
async fn a_discarded_session_stops_only_the_affected_rule_until_explicit_reenable() {
    let site = Workshop::new().await;
    let owner = site.open().await;
    assert_eq!(
        owner.save(&site.admin, OTHER, None, rule(SESSION)).await,
        Err(Problem::Missing.into())
    );
    let saved = owner
        .save(&site.admin, OTHER, None, rule(site.place))
        .await
        .unwrap();
    site.start(SESSION).await;
    site.finish(SESSION).await;
    site.write("delete from dryer_sessions where id=$1", SESSION)
        .await;
    owner
        .save(&site.admin, ACTIVE, None, rule(site.place))
        .await
        .unwrap();
    site.start(SECOND).await;
    site.finish(SECOND).await;
    owner.reconcile().await.unwrap();
    assert_eq!(site.sent(), [(ACTIVE, expected(SECOND))]);
    let states = owner.list(&site.admin).await.unwrap();
    assert_eq!(
        states.iter().find(|s| s.id == OTHER).unwrap().problem,
        Some(Problem::Gap)
    );
    owner
        .save(&site.admin, OTHER, Some(saved.revision), rule(site.place))
        .await
        .unwrap();
    owner.reconcile().await.unwrap();
    assert_eq!(owner.history(&site.admin, OTHER).await.unwrap(), []);
}
