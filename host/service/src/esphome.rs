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
        Catalog, DeviceError, Endpoint, Operation, Provider, Sample, SourceHold, SwitchCommand,
        SwitchOutcome,
    },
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

impl Drop for Active {
    fn drop(&mut self) {
        // No commands or commits in flight. An old subscriber has no
        // sender for its successor's live slots.
        self.worker.abort();
    }
}

impl EspHome {
    /// Enable a reviewed registration or replace the current version.
    /// Host issues a fresh revision even when only the credential changes.
    ///
    /// # Errors
    /// Refuses stale writers and in-place changes to the device or channels.
    pub async fn configure(
        &self,
        expected: Option<SourceVersion>,
        next: Registration,
        connection: Connection,
    ) -> Result<(), DeviceError> {
        let mut source = self.writer(expected).await?;
        if let Some(old) = source.as_ref() {
            let prior = &old.registration;
            let same = prior.version.source == next.version.source
                && prior.routes == next.routes
                && old.address == connection.address
                && old.mac == connection.mac;
            if prior.version.revision == next.version.revision
                || (prior.generation == next.generation && !same)
            {
                return Err(DeviceError::SourceChanged);
            }
        }
        let (send, updates) = watch::channel(Live::new(&next));
        let registration = Arc::new(next);
        *source = Some(Active {
            address: connection.address,
            mac: connection.mac,
            worker: tokio::spawn(connection.run(registration.clone(), send, self.clock.clone())),
            registration,
            updates,
        });
        Ok(())
    }

    /// Stop the subscriber and discard the live slots.
    ///
    /// # Errors
    /// Refuses stale writers and outstanding source holds.
    pub async fn disable(&self, expected: SourceVersion) -> Result<(), DeviceError> {
        *self.writer(Some(expected)).await? = None;
        Ok(())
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
