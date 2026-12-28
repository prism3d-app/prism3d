//! Real Host and Automations owners. Only deployment, feed and delivery
//! are fixtures; no package starts a worker or contacts a device here.

use std::{
    num::NonZeroU64,
    pin::Pin,
    sync::{Arc, Mutex},
};

use automations_service::{
    Automations,
    ports::{
        Access, Admin, Admission, Custody, Execution, Feed, FeedId, Generation, Input, Inputs,
        Mount, MountGeneration, Notification, Position, Records,
    },
};
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{
        ActionId, Destination, DestinationId, DestinationRevision, Error, Evidence, Fact, FactId,
        Machine, Mode, Operation, Outcome, OutcomeOfDelivery, Problem, Rule, RuleId, Rules, Status,
        Trigger,
    },
    host::automation_access_v1::{self, AdminHold, Grant, Permissions, RunHold},
    snapshots_v1::History,
};
use prism3d_host::{LocalAutomationPermissions, LocalIdentity};
use uuid::Uuid;

use super::{ada_in, common, grace_joins, headers, login, permissions};

#[path = "grant_writes.rs"]
mod grant_writes;

const RULE: Rule = Rule {
    condition: None,
    mode: Mode::Enabled,
    trigger: Trigger::Job {
        machine: Machine(Uuid::from_u128(1)),
        outcome: Some(Outcome::Finished),
    },
    notify: Destination {
        id: DestinationId(Uuid::from_u128(2)),
        revision: DestinationRevision(Uuid::from_u128(3)),
    },
};

fn mount() -> Mount {
    Mount {
        history: History {
            installation: Uuid::from_u128(4).into(),
            timeline: Uuid::from_u128(5).into(),
        },
        generation: MountGeneration(Uuid::from_u128(6)),
    }
}

#[derive(Clone, Default)]
struct Jobs(Arc<Mutex<Vec<Fact>>>);

impl Records for Jobs {
    fn next(&self, after: Position) -> Operation<'_, Option<(Position, Fact)>> {
        Box::pin(async move {
            Ok(self
                .0
                .lock()
                .unwrap()
                .get(usize::try_from(after.0).unwrap())
                .map(|fact| (Position(after.0 + 1), *fact)))
        })
    }
}

impl Admin for Jobs {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            if rule != RULE {
                return Err(Error::Forbidden);
            }
            Ok(())
        })
    }

    fn inputs(&self, status: Status) -> Operation<'_, Inputs> {
        Box::pin(async move {
            self.visible(status.rule).await?;
            Ok(Inputs {
                condition: None,
                trigger: Input::Records {
                    feed: Feed {
                        source: FeedId(Uuid::from_u128(7)),
                        timeline: Generation(Uuid::from_u128(8)),
                    },
                    tail: Position(u64::try_from(self.0.lock().unwrap().len()).unwrap()),
                    port: Box::new(self.clone()),
                },
            })
        })
    }
}

#[derive(Clone, Default)]
struct Mail(Arc<Mutex<Vec<(RuleId, Fact)>>>);

struct Delivery(RuleId, Mail);

impl Notification for Delivery {
    fn send(
        &self,
        _: ActionId,
        fact: Fact,
    ) -> Pin<Box<dyn Future<Output = OutcomeOfDelivery> + Send + '_>> {
        Box::pin(async move {
            self.1.0.lock().unwrap().push((self.0, fact));
            OutcomeOfDelivery::Delivered
        })
    }
}

struct Release {
    permissions: LocalAutomationPermissions,
    grant: Grant,
    jobs: Jobs,
    mail: Mail,
}

impl Access for Release {
    fn custody(&self) -> Result<Custody, Error> {
        Ok(Custody::from_guard(mount(), Admission::Live, ()))
    }

    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (&self.permissions, &self.grant)
    }

    fn admin<'a>(&'a self, _: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async { Ok(Box::new(self.jobs.clone()) as Box<dyn Admin>) })
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            let status = hold.status();
            Ok(Execution {
                inputs: self.jobs.inputs(status).await?,
                destination: Box::new(Delivery(status.id, self.mail.clone())),
            })
        })
    }

    fn now(&self) -> DateTime<Utc> {
        DateTime::UNIX_EPOCH
    }
}

#[tokio::test]
async fn restored_admin_privileges_do_not_revive_a_rule_or_block_another_enabler() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, person) = grace_joins(&app, &ada).await;
    let profile = Uuid::parse_str(&person).unwrap();
    let change = async |version, role| {
        permissions::change(&app.host, &headers(&ada), profile, version, role)
            .await
            .unwrap();
    };
    change(0, permissions::Grant::Admin).await;
    let grace = login(&app, &mut key).await;
    let jobs = Jobs::default();
    let mail = Mail::default();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("automations.db");
    let open = async |identity: LocalIdentity| {
        let (grant, verifier) = automation_access_v1::bind();
        let release = Release {
            permissions: LocalAutomationPermissions::new(identity, verifier, mount().history)
                .unwrap(),
            grant,
            jobs: jobs.clone(),
            mail: mail.clone(),
        };
        Automations::sqlite(&path, mount(), Arc::new(release))
            .await
            .unwrap()
    };
    let revoked = RuleId(Uuid::from_u128(9));
    let active = RuleId(Uuid::from_u128(10));
    {
        let identity = LocalIdentity::new(app.host.clone());
        let owner = open(identity.clone()).await;
        for (cookie, rule) in [(&grace, revoked), (&ada, active)] {
            let (caller, _) = identity
                .verified_session(&headers(cookie))
                .await
                .unwrap()
                .unwrap();
            owner.save(&caller, rule, None, RULE).await.unwrap();
        }
    }
    change(1, permissions::Grant::Suspended).await;
    change(2, permissions::Grant::Admin).await;
    let fact = Fact {
        id: FactId(Uuid::from_u128(11)),
        revision: NonZeroU64::MIN,
        at: DateTime::UNIX_EPOCH,
        evidence: Evidence::Job(Outcome::Finished),
    };
    jobs.0.lock().unwrap().push(fact);
    let identity = LocalIdentity::new(app.host.clone());
    let owner = open(identity.clone()).await;
    owner.reconcile().await.unwrap();
    owner.reconcile().await.unwrap();
    let (caller, _) = identity
        .verified_session(&headers(&ada))
        .await
        .unwrap()
        .unwrap();
    let rules = owner.list(&caller).await.unwrap();
    let status = |id| rules.iter().find(|rule| rule.id == id).unwrap().problem;
    assert_eq!(status(revoked), Some(Problem::Revoked));
    assert_eq!(status(active), None);
    assert_eq!(owner.history(&caller, revoked).await.unwrap(), []);
    assert_eq!(*mail.0.lock().unwrap(), [(active, fact)]);
}
