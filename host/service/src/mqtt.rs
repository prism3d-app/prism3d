//! Optional, read-only MQTT 3.1.1 device provider. A broker subscription
//! proves neither exclusive relay ownership nor permission to switch power.

mod connection;
mod live;
mod payload;
mod registration;
#[cfg(test)]
mod tests;

use std::{net::Ipv4Addr, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::host::{
    configuration_v1::SourceVersion,
    devices_v1::{
        Catalog, DeviceError, Endpoint, Operation, Provider, Sample, SourceHold, SwitchCommand,
        SwitchOutcome,
    },
};
use tokio::{
    sync::{OwnedRwLockReadGuard, RwLock, watch},
    task::JoinHandle,
    time::timeout,
};

pub use connection::Connection;
use live::Live;
pub use registration::{Mapping, Registration};

// A slow consumer can delay rotation, but never bypass an in-flight source hold.
const HOLD_WAIT: Duration = Duration::from_secs(5);

// Wall time validates publisher timestamps. Reads and local failures use
// the same high-water mark so correcting UTC cannot undo an observed gap.
struct Clock {
    wall: Box<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    latest: std::sync::Mutex<DateTime<Utc>>,
}

struct Time {
    wall: DateTime<Utc>,
    now: DateTime<Utc>,
}

impl Clock {
    fn new(wall: impl Fn() -> DateTime<Utc> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            wall: Box::new(wall),
            latest: std::sync::Mutex::new(DateTime::<Utc>::MIN_UTC),
        })
    }

    fn read(&self) -> Time {
        let wall = (self.wall)();
        let mut latest = self
            .latest
            .lock()
            .expect("only UTC comparison holds the clock lock");
        *latest = wall.max(*latest);
        Time { wall, now: *latest }
    }
}

/// One Host registration. Constructing it does not open a socket or start
/// a timer. Share it via `bind_devices`, not by sharing broker credentials.
pub struct Mqtt {
    subscription: Arc<RwLock<Subscription>>,
    clock: Arc<Clock>,
}

impl Default for Mqtt {
    fn default() -> Self {
        Self {
            subscription: Arc::default(),
            clock: Clock::new(Utc::now),
        }
    }
}

#[derive(Default)]
struct Subscription {
    active: Option<Active>,
    // Only the initial enrollment can accept reports from before enablement.
    previously_enabled: bool,
}

struct Active {
    address: Ipv4Addr,
    registration: Arc<Registration>,
    live: watch::Receiver<Live>,
    worker: JoinHandle<()>,
}

impl Drop for Active {
    fn drop(&mut self) {
        // The task only receives telemetry. Nothing can be mid-command or
        // mid-commit, and an old receiver can never write into a new one.
        self.worker.abort();
    }
}

impl Mqtt {
    /// Enable an explicitly configured connection, or rotate its credentials
    /// using the exact current version. Host supplies never-reused revisions.
    ///
    /// # Errors
    /// Refuses a stale update or an in-place change to the device namespace.
    pub async fn configure(
        &self,
        expected: Option<SourceVersion>,
        next: Registration,
        connection: Connection,
    ) -> Result<(), DeviceError> {
        let mut subscription = self.writer(expected).await?;
        if let Some(old) = subscription.active.as_ref() {
            old.registration
                .check_change(&next, old.address == connection.address)?;
        }
        // Re-enable and direct rotation must both reject evidence received
        // before this change, including reports sent while disabled.
        let cutoff = subscription
            .previously_enabled
            .then(|| self.clock.read().now);
        let live = Live::new(&next, cutoff);
        let registration = Arc::new(next);
        let address = connection.address;
        let (send, live) = watch::channel(live);
        let worker = tokio::spawn(connection.run(registration.clone(), send, self.clock.clone()));
        subscription.previously_enabled = true;
        subscription.active = Some(Active {
            address,
            registration,
            live,
            worker,
        });
        Ok(())
    }

    /// Remove a matching registration and stop its subscriber.
    ///
    /// # Errors
    /// Refuses a stale version or an outstanding source fence.
    pub async fn disable(&self, expected: SourceVersion) -> Result<(), DeviceError> {
        let mut subscription = self.writer(Some(expected)).await?;
        self.clock.read();
        subscription.active = None;
        Ok(())
    }

    async fn writer(
        &self,
        expected: Option<SourceVersion>,
    ) -> Result<tokio::sync::RwLockWriteGuard<'_, Subscription>, DeviceError> {
        let subscription = timeout(HOLD_WAIT, self.subscription.write())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if subscription.active.as_ref().map(|a| a.registration.version) != expected {
            return Err(DeviceError::SourceChanged);
        }
        Ok(subscription)
    }

    async fn read(&self) -> Result<OwnedRwLockReadGuard<Subscription>, DeviceError> {
        let subscription = timeout(HOLD_WAIT, self.subscription.clone().read_owned())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if subscription
            .active
            .as_ref()
            .is_some_and(|a| a.live.has_changed().is_err())
        {
            return Err(DeviceError::Unavailable);
        }
        Ok(subscription)
    }
}

impl Provider for Mqtt {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async move {
            let guard = self.read().await?;
            let Some(active) = guard.active.as_ref() else {
                return Ok(None);
            };
            active
                .live
                .borrow()
                .discover(&active.registration, self.clock.read().now)
                .map(Some)
        })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let guard = self.read().await?;
            let active = guard.active.as_ref().ok_or(DeviceError::SourceChanged)?;
            let (catalog, sample) = active.live.borrow().snapshot(
                &active.registration,
                endpoint,
                self.clock.read().now,
            )?;
            Ok(Box::new(Held {
                _registration: guard,
                catalog,
                sample,
                clock: self.clock.clone(),
            }) as Box<dyn SourceHold>)
        })
    }
}

// Holding the registration blocks replacement, not new telemetry.
struct Held {
    _registration: OwnedRwLockReadGuard<Subscription>,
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
