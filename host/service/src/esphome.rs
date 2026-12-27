//! Optional direct ESPHome native API provider. A sensor subscription
//! confers no right to operate a relay, even when the node advertises one.

mod connection;
mod live;
mod registration;
#[cfg(test)]
mod tests;
mod wire;

use std::{net::SocketAddrV4, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::host::{
    configuration_v1::SourceVersion,
    devices_v1::{
        Authority, Catalog, DeviceError, Endpoint, Operation, PermissionHold, Provider, Sample,
        SourceHold, SwitchCommand, SwitchOutcome,
    },
    identity_v1::{Action, Caller},
    source_bindings_v1::{SourceBindingChecks, SourceChange, SourceChangeError},
};
use tokio::{
    sync::{OwnedRwLockReadGuard, RwLock, RwLockWriteGuard, watch},
    task::JoinHandle,
    time::timeout,
};

use crate::device_measurement::Clock;
pub use connection::Connection;
use live::Live;
pub use registration::{Registration, Sensor};

// Configuration changes wait for owner transactions, never bypass them.
const HOLD_WAIT: Duration = Duration::from_secs(5);
type Source = Option<Active>;

/// One Host-owned subscriber. Starts disabled; share it via `bind_devices`.
pub struct EspHome {
    source: Arc<RwLock<Source>>,
    clock: Arc<Clock>,
}

impl Default for EspHome {
    fn default() -> Self {
        Self {
            source: Arc::default(),
            clock: Clock::new(Utc::now),
        }
    }
}

struct Active {
    address: SocketAddrV4,
    mac: [u8; 6],
    registration: Arc<Registration>,
    updates: watch::Receiver<Live>,
    worker: JoinHandle<()>,
}

impl Active {
    // Only credential rotation can keep the generation and skip owner
    // probes. Derive the policy from the actual mutation, never the caller.
    fn classify(
        &self,
        next: &Registration,
        connection: &Connection,
    ) -> Result<SourceChange, DeviceError> {
        let prior = &self.registration;
        if prior.version.revision == next.version.revision {
            return Err(DeviceError::SourceChanged);
        }
        if prior.generation != next.generation {
            return Ok(SourceChange::Replace);
        }
        if prior.version.source != next.version.source
            || prior.routes != next.routes
            || self.address != connection.address
            || self.mac != connection.mac
        {
            return Err(DeviceError::SourceChanged);
        }
        Ok(SourceChange::RotateCredentials)
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        // No commands or commits in flight. An old subscriber has no
        // sender for its successor's live slots.
        self.worker.abort();
    }
}

/// Current Host permission and the release's installed reverse ports.
pub struct Administration<'a> {
    permission: PermissionHold,
    checks: SourceBindingChecks<'a>,
}

impl<'a> Administration<'a> {
    /// Acquire the Admin fence after any draft probe, before the source fence.
    ///
    /// # Errors
    /// Refuses absent, expired and non-Admin grants.
    pub async fn hold(
        authority: &dyn Authority,
        caller: &Caller,
        checks: SourceBindingChecks<'a>,
    ) -> Result<Self, DeviceError> {
        let permission = authority.hold(caller, Action::Administer).await?;
        Ok(Self { permission, checks })
    }

    async fn check(
        self,
        source: SourceVersion,
        change: SourceChange,
    ) -> Result<PermissionHold, DeviceError> {
        match timeout(HOLD_WAIT, self.checks.check(source.source, change)).await {
            Ok(Ok(())) => Ok(self.permission),
            Ok(Err(SourceChangeError::Bound(_))) => Err(DeviceError::BindingChanged),
            Ok(Err(SourceChangeError::Unverified { .. })) | Err(_) => Err(DeviceError::Unavailable),
        }
    }
}

/// Admin and exclusive source fences after reverse checks. Commit the
/// protected configuration while holding both, then apply without an await.
#[must_use = "dropping the change leaves the running source untouched"]
pub struct Change<'a> {
    _permission: PermissionHold,
    source: RwLockWriteGuard<'a, Source>,
    next: Option<(Registration, Connection)>,
    clock: Arc<Clock>,
}

impl std::fmt::Debug for Change<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Change").finish_non_exhaustive()
    }
}

impl Change<'_> {
    /// Apply the approved change and release the exclusive source fence.
    pub fn apply(mut self) {
        *self.source = self.next.map(|(next, connection)| {
            let (send, updates) = watch::channel(Live::new(&next));
            let registration = Arc::new(next);
            Active {
                address: connection.address,
                mac: connection.mac,
                worker: tokio::spawn(connection.run(registration.clone(), send, self.clock)),
                registration,
                updates,
            }
        });
    }
}

impl EspHome {
    /// Reserve enablement or replacement and check binding owners.
    /// Host issues a fresh revision even when only the credential changes.
    ///
    /// # Errors
    /// Refuses stale writers, blocked changes and in-place retargeting.
    pub async fn prepare(
        &self,
        admin: Administration<'_>,
        expected: Option<SourceVersion>,
        next: Registration,
        connection: Connection,
    ) -> Result<Change<'_>, DeviceError> {
        let source = self.writer(expected).await?;
        let permission = if let Some(old) = source.as_ref() {
            let change = old.classify(&next, &connection)?;
            admin.check(old.registration.version, change).await?
        } else {
            admin.permission
        };
        Ok(Change {
            _permission: permission,
            source,
            next: Some((next, connection)),
            clock: self.clock.clone(),
        })
    }

    /// Reserve removal and ask installed owners about the exact old source.
    ///
    /// # Errors
    /// Refuses stale writers, outstanding holds and bound or unverified sources.
    pub async fn prepare_removal(
        &self,
        admin: Administration<'_>,
        expected: SourceVersion,
    ) -> Result<Change<'_>, DeviceError> {
        let source = self.writer(Some(expected)).await?;
        Ok(Change {
            _permission: admin.check(expected, SourceChange::Remove).await?,
            source,
            next: None,
            clock: self.clock.clone(),
        })
    }

    async fn writer(
        &self,
        expected: Option<SourceVersion>,
    ) -> Result<RwLockWriteGuard<'_, Source>, DeviceError> {
        let source = timeout(HOLD_WAIT, self.source.write())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if source.as_ref().map(|s| s.registration.version) != expected {
            return Err(DeviceError::SourceChanged);
        }
        Ok(source)
    }

    async fn read(&self) -> Result<OwnedRwLockReadGuard<Source>, DeviceError> {
        let guard = timeout(HOLD_WAIT, self.source.clone().read_owned())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if let Some(active) = guard.as_ref() {
            active.updates.borrow().check_identity()?;
            active
                .updates
                .has_changed()
                .or(Err(DeviceError::Unavailable))?;
        }
        Ok(guard)
    }
}

impl Provider for EspHome {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async move {
            let guard = self.read().await?;
            let Some(active) = guard.as_ref() else {
                return Ok(None);
            };
            active
                .updates
                .borrow()
                .discover(&active.registration, self.clock.read().now)
                .map(Some)
        })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let guard = self.read().await?;
            let active = guard.as_ref().ok_or(DeviceError::SourceChanged)?;
            let (catalog, sample) = active
                .updates
                .borrow()
                .snapshot(&active.registration, endpoint)?;
            Ok(Box::new(Held {
                _source: guard,
                catalog,
                sample,
                clock: self.clock.clone(),
            }) as Box<dyn SourceHold>)
        })
    }
}

struct Held {
    _source: OwnedRwLockReadGuard<Source>,
    catalog: Catalog,
    sample: Option<Sample>,
    clock: Arc<Clock>,
}

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    fn latest(&self) -> Option<Sample> {
        self.sample
    }

    fn now(&self) -> DateTime<Utc> {
        self.clock.read().now
    }

    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        Box::pin(async { Err(DeviceError::Unsupported) })
    }
}
