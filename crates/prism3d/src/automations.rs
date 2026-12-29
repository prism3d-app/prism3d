//! Trusted, in-process composition. No installed worker until the release
//! can supply independent custody, binding exclusion and safe delivery.

mod access;
mod delivery;
mod hints;

use std::{path::Path, sync::Arc};

use automations_service::{
    Automations, ReceiptPage, StartError,
    ports::{Custody, Mount, Notification, Receipts},
};
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{ActionId, Error, Operation, Rule, Rules, Status},
    host::automation_access_v1::{AdminHold, RunHold},
    snapshots_v1::{History, Product},
};
use prism3d_host::{LocalIdentity, SettingsKey, notifications::automation::Lineage};
use prism3d_snapshots::{Config, owner_v2::Participant};
use tokio::sync::{Mutex, OwnedMutexGuard};

use access::Release;
pub use access::{Assignments, Capture, Filament, Machines};
use hints::Hints;

/// Recheck the exact externally witnessed mount for every operation.
/// Only grant Live under writer exclusion after verifying lineage, input
/// coverage and delivery recovery. Never infer this from an owner image.
pub trait Deployment: Send + Sync {
    /// # Errors
    /// Refuse unverifiable custody. A known restore awaiting approval
    /// may instead supply a recovery-only permit.
    fn custody(&self) -> Result<Custody, Error>;

    /// Release time for input freshness and scheduling. It must never
    /// substitute for the observed history or establish continuity.
    fn now(&self) -> DateTime<Utc>;
}

/// Request-local permissions. Hold visibility and destination fences
/// until dropped. Never call back into Host under the interactive lock.
pub trait References: Send + Sync {
    /// # Errors
    /// Refuse hidden historical resources or destinations, independently
    /// of whether the current binding or destination can still be used.
    /// Return `Forbidden` for denial and `Unavailable` for an unverifiable
    /// check. Only the release can classify a domain as omitted.
    fn visible(&self, rule: Rule) -> Operation<'_, ()>;

    /// # Errors
    /// Verify the exact enabled destination revision for save or preview.
    fn enabled(&self, status: Status) -> Operation<'_, ()>;
}

/// Supplied by trusted composition, not an editor or provider. Bound
/// objects must not escape their operation or start detached work.
pub trait Delivery: Send + Sync {
    /// # Errors
    /// Deny unverified reference access.
    fn admin(&self, hold: &AdminHold) -> Result<Box<dyn References>, Error>;

    /// # Errors
    /// Refuse a revoked, unavailable or replaced destination. The returned
    /// port must fence its exact revision through the result commit.
    fn bind<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Box<dyn Notification>>;
}

/// Automations' own store, never a peer connection.
pub enum Database<'a> {
    Sqlite(&'a Path),
    Postgres(&'a str),
}

/// Normal release composition uses Host. A supplied adapter is for trusted
/// boundary fixtures and does not grant access to Host's receipt ledger.
pub enum NotificationDelivery {
    Host {
        key: Option<Arc<SettingsKey>>,
        lineage: Arc<dyn Lineage>,
    },
    Supplied(Arc<dyn Delivery>),
}

/// Use the same Host audience, session registry, assignment gates and
/// recorder as the release's other callers. An absent dependency in a
/// selected domain is an outage, not a change to the product.
pub struct Registration<'a> {
    pub identity: LocalIdentity,
    pub host_history: History,
    pub deployment: Arc<dyn Deployment>,
    pub mount: Mount,
    pub database: Database<'a>,
    pub snapshot: Config,
    pub delivery: NotificationDelivery,
    pub machines: Option<Machines<'a>>,
    pub filament: Option<Filament<'a>>,
    pub capture: Option<Capture<'a>>,
}

/// One slot per release. Deployment custody separately excludes other
/// processes and replacement installations.
pub struct Installation {
    product: Product,
    slot: Arc<Mutex<()>>,
}

#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error("the release already has an Automations owner")]
    AlreadyOpen,
    #[error("cannot bind the Automations audience")]
    Registration(#[from] Error),
    #[error("cannot start the Automations owner")]
    Owner(#[from] StartError),
}

impl Installation {
    #[must_use]
    pub fn new(product: Product) -> Self {
        Self {
            product,
            slot: Arc::default(),
        }
    }

    /// Standalone Projects never requests configuration, subscribes or
    /// opens a database. Register the v2 image even with no rules.
    /// # Errors
    /// A failed registration is not an omitted owner.
    pub async fn open<'a>(
        &self,
        configure: impl FnOnce() -> Registration<'a>,
    ) -> Result<Option<Runtime>, OpenError> {
        if self.product == Product::Projects {
            return Ok(None);
        }
        let slot = self
            .slot
            .clone()
            .try_lock_owned()
            .or(Err(OpenError::AlreadyOpen))?;
        let config = configure();
        let access::Registered {
            access,
            hints,
            receipts,
        } = Release::bind(self.product, &config)?;
        let access = Arc::new(access);
        let owner = match config.database {
            Database::Sqlite(path) => Automations::sqlite(path, config.mount, access).await?,
            Database::Postgres(url) => Automations::postgres(url, config.mount, access).await?,
        };
        Ok(Some(Runtime {
            snapshot: owner.snapshot(config.snapshot),
            owner,
            hints: Mutex::new(hints),
            receipts,
            _slot: slot,
        }))
    }
}

/// Keep this with the release supervisor; expose only `rules()` to ingress.
pub struct Runtime {
    owner: Automations,
    snapshot: Participant,
    hints: Mutex<Hints>,
    receipts: Option<Box<dyn Receipts>>,
    _slot: OwnedMutexGuard<()>,
}

impl Runtime {
    #[must_use]
    pub fn rules(&self) -> &dyn Rules {
        &self.owner
    }

    /// For the coordinator under its common writer fence. This is not a
    /// complete installation roster and cannot be added to a v1 manifest.
    #[must_use]
    pub fn snapshot(&self) -> &Participant {
        &self.snapshot
    }

    /// Exclusive receipt inspection does not upgrade deployment admission.
    /// # Errors
    /// Propagate unverifiable custody or owner state.
    pub async fn reconcile_receipts(
        &mut self,
        after: Option<ActionId>,
    ) -> Result<ReceiptPage, Error> {
        let receipts = self
            .receipts
            .as_deref()
            .ok_or(prism3d_contracts::automations_v1::Problem::Unavailable)?;
        self.owner.reconcile_receipts(receipts, after).await
    }

    /// Perform one supervised catch-up pass without starting a loop.
    /// # Errors
    /// Propagate custody or store failure to the release.
    pub async fn reconcile(&self) -> Result<Option<DateTime<Utc>>, Error> {
        self.owner.reconcile().await
    }

    /// Run one worker until shutdown. All child futures are scoped to this
    /// call: stopping or cancelling drops the subscriptions' waits and any
    /// pending send, leaving its durable uncertain marker for reconciliation.
    /// # Errors
    /// Refuse competing loops. Return fatal owner errors to the supervisor;
    /// never silently reopen an unverified store.
    pub async fn run(&self, shutdown: impl Future<Output = ()>) -> Result<(), Error> {
        let mut hints = self.hints.try_lock().or(Err(Error::Conflict))?;
        let (wake, receiver) = tokio::sync::watch::channel(());
        tokio::select! {
            biased;
            () = shutdown => Ok(()),
            result = self.owner.run(receiver) => result,
            never = hints.forward(wake) => match never {},
        }
    }
}
