//! One release-owned refresh loop per configured connection. Discovery,
//! Machines controls and history publication share the same live adapter.

mod dryer;
pub(crate) mod projection;
mod publication;

use std::{
    collections::{HashMap, HashSet},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::{
        Authority, BindingOwner, Capability, DeviceError, DeviceGrant, Devices, Endpoint,
        MeterSource, Operation, Provider, Sample, bind_device_host, bind_devices,
    },
    observations::measurements_v1::{
        MeasurementWriter, ProducerAccess, ResourceOwner, WriteOutcome, bind_producer,
    },
};
use tokio::{sync::watch, task::JoinHandle};

pub use self::dryer::{AssistedTemperature, DryerError, DryerStatus};
use self::{dryer::Dryers, publication::Destination};
use crate::{LocalHomeAssistant, tasmota::Tasmota};
use prism3d_home_assistant::HomeAssistantDevices;

#[derive(Clone)]
enum Source {
    HomeAssistant(Arc<LocalHomeAssistant>),
    Independent(Arc<dyn PowerProvider>, Arc<dyn Authority>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Connection {
    Unconfigured,
    Connected,
}

/// Evidence from one validated provider request, including explicit outages.
pub struct Batch {
    pub status: Result<Connection, DeviceError>,
    pub captured_at: DateTime<Utc>,
    /// Earlier outages without this poll's assignment snapshot. Graph only.
    pub prior_outages: Vec<Sample>,
    pub outages_lost: bool,
    pub samples: Vec<Sample>,
}

/// Trusted release adapter. Poll all consumers together, never reconstruct
/// a batch by reading live slots after the provider request.
pub trait PowerProvider: Provider {
    /// Interval between refreshes without change hints.
    fn cadence(&self) -> Duration;

    /// Collect at most one input per channel under one source revision.
    ///
    /// # Errors
    /// Refuse unverifiable state. Report probe failures with known outages
    /// in the batch instead, so they can precede reconnects in history.
    fn poll_power(&self) -> Operation<'_, Option<Batch>>;
}

impl PowerProvider for HomeAssistantDevices {
    fn cadence(&self) -> Duration {
        // Three missed Core polls expire live state.
        Duration::from_secs(30)
    }

    fn poll_power(&self) -> Operation<'_, Option<Batch>> {
        Box::pin(async move {
            Ok(self.poll().await?.map(|poll| Batch {
                status: poll.catalog.map(|_| Connection::Connected),
                captured_at: poll.captured_at,
                prior_outages: poll.prior_outages,
                outages_lost: poll.outages_lost,
                samples: poll.samples,
            }))
        })
    }
}

impl PowerProvider for Tasmota {
    fn cadence(&self) -> Duration {
        // Two missed plug polls expire live state.
        Duration::from_secs(5)
    }

    fn poll_power(&self) -> Operation<'_, Option<Batch>> {
        Box::pin(async move {
            let poll = self.poll().await?;
            Ok(Some(Batch {
                status: poll.status().map(|()| Connection::Connected),
                captured_at: poll.captured_at,
                prior_outages: Vec::new(),
                outages_lost: false,
                samples: poll.samples().to_vec(),
            }))
        })
    }
}

impl Source {
    fn provider(&self) -> &dyn PowerProvider {
        match self {
            Self::HomeAssistant(host) => host.provider(),
            Self::Independent(provider, _) => provider.as_ref(),
        }
    }
}

/// The release chooses the source and selected series, not a request or a
/// reading. A connection with no selected history still refreshes live slots.
pub struct PowerRefresh {
    source: Source,
    selected: HashMap<Endpoint, Destination>,
    dryers: Option<Box<Dryers>>,
    outages_lost: bool,
    meters: Option<MeterSink>,
}

type MeterSink = Box<dyn Fn(Vec<Sample>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

impl PowerRefresh {
    /// Consume the adapter once. Shared handles may discover and control,
    /// but only the returned refresh owner can start its periodic worker.
    #[must_use]
    pub fn home_assistant(host: LocalHomeAssistant) -> (Self, Arc<LocalHomeAssistant>) {
        let host = Arc::new(host);
        let refresh = Self {
            source: Source::HomeAssistant(host.clone()),
            selected: HashMap::new(),
            dryers: None,
            outages_lost: false,
            meters: None,
        };
        (refresh, host)
    }

    /// Retain the shared handle for enrollment and replacement under the
    /// same lock as discovery, publication and explicit commands.
    #[must_use]
    pub fn tasmota(plug: Tasmota, authority: Arc<dyn Authority>) -> (Self, Arc<Tasmota>) {
        let plug = Arc::new(plug);
        let refresh = Self::independent(plug.clone(), authority);
        (refresh, plug)
    }

    /// Register one connection whose admission is independent of its source
    /// fence. For shared local Host transactions use `home_assistant` instead.
    #[must_use]
    pub fn independent(provider: Arc<dyn PowerProvider>, authority: Arc<dyn Authority>) -> Self {
        Self {
            source: Source::Independent(provider, authority),
            selected: HashMap::new(),
            dryers: None,
            outages_lost: false,
            meters: None,
        }
    }

    /// Registration callback for Machines. Does not start a worker.
    #[must_use]
    pub fn machines(&self, bindings: Arc<dyn BindingOwner>) -> (DeviceGrant, Devices) {
        self.devices(ResourceOwner::Machines, bindings)
    }

    /// Register one owner-local consumer of watts from this poll, even with
    /// graph capture off. The callback may persist intent, not deliver it.
    pub fn observe_meters<F: Future<Output = ()> + Send + 'static>(
        &mut self,
        observe: impl Fn(Vec<Sample>) -> F + Send + Sync + 'static,
    ) {
        self.meters = Some(Box::new(move |samples| Box::pin(observe(samples))));
    }

    #[must_use]
    pub fn meter_source(&self) -> MeterSource {
        match &self.source {
            Source::HomeAssistant(host) => host.meter_source(),
            Source::Independent(provider, _) => MeterSource::new(provider.clone()),
        }
    }

    /// Bind place monitoring to the same provider, live slots and authority
    /// as the publisher, without registering Machines or a second poller.
    #[must_use]
    pub fn filament(&self, bindings: Arc<dyn BindingOwner>) -> (DeviceGrant, Devices) {
        self.devices(ResourceOwner::Filament, bindings)
    }

    fn devices(
        &self,
        owner: ResourceOwner,
        bindings: Arc<dyn BindingOwner>,
    ) -> (DeviceGrant, Devices) {
        match &self.source {
            Source::HomeAssistant(host) => bind_device_host(owner, host.clone(), bindings),
            Source::Independent(plug, authority) => {
                bind_devices(owner, authority.clone(), plug.clone(), bindings)
            }
        }
    }

    /// Select a channel once even if several consumers need it. Call only
    /// after the release has activated this generation in Observations.
    ///
    /// # Errors
    /// Switches and unrelated sensor roles are not power history.
    pub fn capture<W: MeasurementWriter + 'static>(
        &mut self,
        endpoint: Endpoint,
        writer: impl FnOnce(ProducerAccess) -> W,
    ) -> Result<(), DeviceError> {
        if !matches!(
            endpoint.channel.capability,
            Capability::Power | Capability::Energy
        ) {
            return Err(DeviceError::Unsupported);
        }
        let series = endpoint.series().ok_or(DeviceError::Unsupported)?;
        self.selected.entry(endpoint).or_insert_with(|| {
            let (grant, access) = bind_producer(series);
            Destination::new(grant, writer(access))
        });
        Ok(())
    }

    /// Inspect after shutdown, before changing credentials or retiring a
    /// selection. Entries retain their original targets and per-series order.
    /// Resume with the original version to retry transiently refused inputs.
    pub fn unresolved(&self) -> impl Iterator<Item = Sample> + '_ {
        self.selected.values().flat_map(Destination::unresolved)
    }

    /// Stop publication without retiring live slots or releasing a switch.
    /// Account for any returned gap before selecting the same series again.
    #[must_use = "unpublished observations must be reconciled before resuming capture"]
    pub fn stop_capture(&mut self, endpoint: Endpoint) -> Vec<Sample> {
        self.selected
            .remove(&endpoint)
            .map(|channel| channel.unresolved().collect())
            .unwrap_or_default()
    }

    /// Start immediately. Changes and reconnect hints coalesce during a poll.
    /// The loop never overlaps polls or replays missed ticks in a burst.
    #[must_use]
    pub fn start(self) -> PowerMonitor {
        let (wake, changes) = watch::channel(());
        let (reports, latest) = watch::channel(None);
        let task = tokio::spawn(self.run(changes, reports));
        PowerMonitor { task, wake, latest }
    }
}

/// Health and publication receipts are independent. A failed transport can
/// produce durable outages; a failed writer cannot invalidate a live reading.
#[derive(Clone, Debug)]
pub struct Refresh {
    pub status: Result<Connection, DeviceError>,
    /// Latched if the provider overflowed its unpublished outage buffer.
    pub outages_lost: bool,
    /// Separate from graph history. Covers both temperature and paired writes.
    pub dryers: Option<DryerStatus>,
    /// Channels with an in-flight write. Health is visible before they finish.
    pub pending: HashSet<Endpoint>,
    pub writes: HashMap<Endpoint, Result<WriteOutcome, DeviceError>>,
}

/// Dropping the last sender requests shutdown without cancelling a pending
/// submission. Join it before replacing the connection or selected series.
pub struct PowerMonitor {
    task: JoinHandle<Result<PowerRefresh, ShutdownError>>,
    wake: watch::Sender<()>,
    latest: watch::Receiver<Option<Refresh>>,
}

/// An interrupted publication returns the drained owner for reconciliation.
/// Failure of the monitor itself cannot guarantee a drain.
#[derive(thiserror::Error)]
pub enum ShutdownError {
    #[error("power monitor failed: {0}")]
    Monitor(#[from] tokio::task::JoinError),
    #[error("power publication interrupted: {cause}")]
    Publication {
        #[source]
        cause: tokio::task::JoinError,
        owner: Box<PowerRefresh>,
    },
}

impl std::fmt::Debug for ShutdownError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl PowerMonitor {
    /// Notify after configuration commit or reconnect, never to send a command.
    pub fn changed(&self) {
        self.wake.send_replace(());
    }

    /// Latest completed poll, initially absent. This is not an event journal.
    #[must_use]
    pub fn reports(&self) -> watch::Receiver<Option<Refresh>> {
        self.latest.clone()
    }

    /// Drain any in-flight publish without releasing its source fence early.
    /// Inspect `dryer_status`, `unresolved_temperatures`, `unresolved_dryers`
    /// and `unresolved` on the returned owner. A completed submission may
    /// have been refused. Retire the temperature registration separately
    /// only after reconciling the queue.
    ///
    /// # Errors
    /// Reports an interrupted worker rather than claiming a clean shutdown.
    pub async fn shutdown(self) -> Result<PowerRefresh, ShutdownError> {
        drop(self.wake);
        self.task.await?
    }
}
