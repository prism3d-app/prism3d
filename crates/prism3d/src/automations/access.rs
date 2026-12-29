//! Bind each input audience once. Only the selected rule's port may
//! acquire resource locks or read evidence during an operation.

use std::sync::Arc;

use automations_service::{
    drying, jobs,
    ports::{Access, Admin, Custody, Execution, Inputs, Receipts},
    readings::{ReadingAdmin, Readings},
};
use chrono::{DateTime, Utc};
use printer_service::{AutomationJobs, Sessions};
use prism3d_contracts::{
    automations_v1::{Error, Operation, Problem, Resource, Rule, Status, Trigger},
    filament::completions_v1,
    host::{
        automation_access_v1::{self, AdminHold, Grant, Permissions, RunHold},
        devices_v1::{BindingOwner, recovery},
    },
    machines::automation_jobs_v1 as terminal,
    observations::measurements_v1::ResourceOwner,
    recovery_v1::RecoveryWindow,
    snapshots_v1::{History, Product},
};
use prism3d_host::LocalAutomationPermissions;
use prism3d_observations::{Observations, capture};
use tokio::sync::{Mutex, RwLock};

use super::{Delivery, Deployment, Hints, References, Registration, delivery};

/// The *actual* domain edit gate, shared with every writer of visibility,
/// assignments, source generations and recorder replacement. Leave the
/// registration unavailable if any of those mutations can bypass it.
pub struct Assignments {
    pub owner: Arc<dyn BindingOwner>,
    pub edits: Arc<RwLock<()>>,
}

pub struct Machines<'a> {
    pub database: &'a printer_service::database::Pool,
    pub sessions: &'a Sessions,
    pub verified: terminal::History,
    pub minimum: RecoveryWindow,
    pub assignments: Option<Assignments>,
}

pub struct Filament<'a> {
    pub database: &'a filament_service::Database,
    pub changes: &'a filament_service::Changes,
    pub assignments: Option<Assignments>,
}

/// One existing recorder and independently verified Observations history.
pub struct Capture<'a> {
    pub observations: &'a Observations,
    pub recorder: Arc<Mutex<capture::Recorder>>,
    pub history: History,
}

struct Feeds<J, D, R> {
    jobs: Result<J, Error>,
    drying: Result<D, Error>,
    printers: Result<R, Error>,
    places: Result<R, Error>,
}

impl<J, D, R> Feeds<J, D, R> {
    fn readings(&self, resource: Resource) -> Result<&R, Error> {
        port(match resource {
            Resource::Printer(_) => &self.printers,
            Resource::Location(_) => &self.places,
        })
    }
}

pub(super) struct Release {
    permissions: LocalAutomationPermissions,
    grant: Grant,
    deployment: Arc<dyn Deployment>,
    delivery: Arc<dyn Delivery>,
    feeds: Feeds<jobs::Jobs, drying::Drying, Arc<Readings>>,
}

pub(super) struct Registered {
    pub access: Release,
    pub hints: Hints,
    pub receipts: Option<Box<dyn Receipts>>,
}

impl Machines<'_> {
    fn jobs(source: Option<&Self>, hints: &mut Hints) -> Result<jobs::Jobs, Error> {
        let (access, verify) = terminal::bind();
        let owner = if let Some(source) = source {
            let owner = AutomationJobs::new(
                source.database.clone(),
                source.sessions,
                verify,
                source.verified,
                source.minimum,
            );
            hints.jobs = Some(owner.subscribe(&access).or(Err(Error::Forbidden))?);
            owner
        } else {
            AutomationJobs::references_only(verify)
        };
        Ok(jobs::Jobs::new(Arc::new(owner), access))
    }
}

impl Filament<'_> {
    fn drying(source: Option<&Self>, hints: &mut Hints) -> drying::Drying {
        use filament_service::completions::Feed;

        let (access, verify) = completions_v1::bind();
        let owner = if let Some(source) = source {
            hints.drying = Some(source.changes.completion_wakeups());
            Feed::new(source.database.clone(), verify)
        } else {
            Feed::references_only(verify)
        };
        drying::Drying::new(Arc::new(owner), access)
    }
}

fn readings(
    domain: ResourceOwner,
    assignments: Option<&Assignments>,
    capture: Option<&Capture<'_>>,
) -> Result<Arc<Readings>, Error> {
    let assignments = assignments.ok_or(Problem::Unavailable)?;
    let capture = capture.ok_or(Problem::Unavailable)?;
    let (grant, bindings, access) = recovery::bind(domain, assignments.owner.clone());
    Ok(Arc::new(Readings::new(
        bindings,
        grant,
        capture::recovery(capture.recorder.clone(), access),
        assignments.edits.clone(),
        capture.history,
    )))
}

impl Release {
    pub(super) fn bind(product: Product, config: &Registration<'_>) -> Result<Registered, Error> {
        if config.host_history.installation != config.mount.history.installation {
            return Err(Problem::Gap.into());
        }
        let (grant, verifier) = automation_access_v1::bind();
        let permissions = LocalAutomationPermissions::new(
            config.identity.clone(),
            verifier,
            config.host_history,
        )?;
        let delivery::Registered { delivery, receipts } =
            delivery::bind(&permissions, &config.delivery);
        // Only product selection can omit an owner. An outage removes
        // live reads and wake-ups, never the owner's reference policy.
        let machines = match product {
            Product::Printers | Product::Workshop => Ok(config.machines.as_ref()),
            Product::Filament | Product::Projects => Err(Problem::Missing.into()),
        };
        let filament = match product {
            Product::Filament | Product::Workshop => Ok(config.filament.as_ref()),
            Product::Printers | Product::Projects => Err(Problem::Missing.into()),
        };
        let mut hints = Hints::default();
        let jobs = machines.and_then(|source| Machines::jobs(source, &mut hints));
        let drying = filament.map(|source| Filament::drying(source, &mut hints));
        let capture = config.capture.as_ref();
        let printers = machines.and_then(|source| {
            readings(
                ResourceOwner::Machines,
                source.and_then(|machines| machines.assignments.as_ref()),
                capture,
            )
        });
        let places = filament.and_then(|source| {
            readings(
                ResourceOwner::Filament,
                source.and_then(|filament| filament.assignments.as_ref()),
                capture,
            )
        });
        if printers.is_ok() || places.is_ok() {
            hints.readings = capture.map(|source| source.observations.subscribe());
        }
        let access = Self {
            permissions,
            grant,
            deployment: config.deployment.clone(),
            delivery,
            feeds: Feeds {
                jobs,
                drying,
                printers,
                places,
            },
        };
        Ok(Registered {
            access,
            hints,
            receipts,
        })
    }
}

struct Request {
    references: Box<dyn References>,
    feeds: Feeds<jobs::Administration, drying::Administration, ReadingAdmin>,
}

fn port<T>(source: &Result<T, Error>) -> Result<&T, Error> {
    source.as_ref().map_err(|error| *error)
}

impl Access for Release {
    fn custody(&self) -> Result<Custody, Error> {
        self.deployment.custody()
    }

    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        (&self.permissions, &self.grant)
    }

    fn now(&self) -> DateTime<Utc> {
        self.deployment.now()
    }

    fn admin<'a>(&'a self, hold: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async move {
            // Bind authority only. Preserve per-domain refusals until a
            // rule selects that domain; don't fail unrelated operations.
            let feeds = Feeds {
                jobs: port(&self.feeds.jobs).and_then(|jobs| jobs.admin(hold)),
                drying: port(&self.feeds.drying).and_then(|drying| drying.admin(hold)),
                printers: port(&self.feeds.printers).map(|readings| readings.admin(hold)),
                places: port(&self.feeds.places).map(|readings| readings.admin(hold)),
            };
            Ok(Box::new(Request {
                references: self.delivery.admin(hold)?,
                feeds,
            }) as Box<dyn Admin>)
        })
    }

    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        Box::pin(async move {
            let rule = hold.status().rule;
            let trigger = match rule.trigger {
                Trigger::Job { .. } => port(&self.feeds.jobs)?.execution(hold).await?,
                Trigger::DryingCompleted { .. } => {
                    port(&self.feeds.drying)?.execution(hold).await?
                }
                Trigger::Reading { resource, .. } => {
                    self.feeds.readings(resource)?.execution(hold).await?
                }
            };
            let condition = match rule.condition {
                Some(test) => Some(self.feeds.readings(test.resource)?.condition(hold).await?),
                None => None,
            };
            Ok(Execution {
                inputs: Inputs { trigger, condition },
                destination: self.delivery.bind(hold).await?,
            })
        })
    }
}

impl Request {
    // Historical assignments need the domain, not live capture.
    fn registered(&self, resource: Resource) -> Result<(), Error> {
        match self.feeds.readings(resource) {
            Ok(_) | Err(Error::Dependency(Problem::Unavailable)) => Ok(()),
            Err(error) => Err(error),
        }
    }
}

impl Admin for Request {
    fn visible(&self, rule: Rule) -> Operation<'_, ()> {
        Box::pin(async move {
            match rule.trigger {
                Trigger::Job { .. } => port(&self.feeds.jobs)?.visible(rule)?,
                Trigger::DryingCompleted { .. } => port(&self.feeds.drying)?.visible(rule)?,
                Trigger::Reading { resource, .. } => self.registered(resource)?,
            }
            if let Some(test) = rule.condition {
                self.registered(test.resource)?;
            }
            self.references.visible(rule).await
        })
    }

    fn inputs(&self, status: Status) -> Operation<'_, Inputs> {
        Box::pin(async move {
            self.references.enabled(status).await?;
            let trigger = match status.rule.trigger {
                Trigger::Job { .. } => port(&self.feeds.jobs)?.input(status).await,
                Trigger::DryingCompleted { .. } => port(&self.feeds.drying)?.input(status).await,
                Trigger::Reading { resource, .. } => {
                    self.feeds.readings(resource)?.input(status).await
                }
            }?;
            let condition = match status.rule.condition {
                Some(test) => Some(
                    self.feeds
                        .readings(test.resource)?
                        .condition(status)
                        .await?,
                ),
                None => None,
            };
            Ok(Inputs { trigger, condition })
        })
    }
}
