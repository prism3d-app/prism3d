//! One release-owned refresh loop per configured connection. Discovery,
//! Machines controls and history publication share the same live adapter.

mod publication;

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use prism3d_contracts::{
    host::devices_v1::{
        Authority, BindingOwner, Capability, DeviceError, DeviceGrant, Devices, Endpoint, Provider,
        Sample, bind_device_host, bind_devices,
    },
    observations::measurements_v1::{
        MeasurementWriter, ProducerAccess, ResourceOwner, WriteOutcome, bind_producer,
    },
};
use tokio::{sync::watch, task::JoinHandle};

use self::publication::Destination;
use crate::{LocalHomeAssistant, tasmota::Tasmota};

#[derive(Clone)]
enum Source {
    HomeAssistant(Arc<LocalHomeAssistant>),
    Tasmota(Arc<Tasmota>, Arc<dyn Authority>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Connection {
    Unconfigured,
    Connected,
}

struct Batch {
    status: Result<Connection, DeviceError>,
    samples: Vec<Sample>,
}

impl Source {
    fn provider(&self) -> &dyn Provider {
        match self {
            Self::HomeAssistant(host) => host.provider(),
            Self::Tasmota(plug, _) => plug.as_ref(),
        }
    }

    fn cadence(&self) -> Duration {
        // Three missed Core polls or two missed plug polls expire live state.
        match self {
            Self::HomeAssistant(_) => Duration::from_secs(30),
            Self::Tasmota(..) => Duration::from_secs(5),
        }
    }

    async fn poll(&self) -> Result<Batch, DeviceError> {
        match self {
            Self::HomeAssistant(host) => {
                let Some(poll) = host.provider().poll().await? else {
                    return Ok(Batch {
                        status: Ok(Connection::Unconfigured),
                        samples: Vec::new(),
                    });
                };
                Ok(Batch {
                    status: poll.catalog.map(|_| Connection::Connected),
                    samples: poll.samples,
                })
            }
            Self::Tasmota(plug, _) => {
                let poll = plug.poll().await?;
                Ok(Batch {
                    status: poll.status().map(|()| Connection::Connected),
                    samples: poll.samples().to_vec(),
                })
            }
        }
    }
}

/// The release chooses the source and selected series, not a request or a
/// reading. A connection with no selected history still refreshes live slots.
pub struct PowerRefresh {
    source: Source,
    selected: HashMap<Endpoint, Destination>,
}

impl PowerRefresh {
    /// Consume the adapter once. Shared handles may discover and control,
    /// but only the returned refresh owner can start its periodic worker.
    #[must_use]
    pub fn home_assistant(host: LocalHomeAssistant) -> (Self, Arc<LocalHomeAssistant>) {
        let host = Arc::new(host);
        let refresh = Self {
            source: Source::HomeAssistant(host.clone()),
            selected: HashMap::new(),
        };
        (refresh, host)
    }

    /// Retain the shared handle for enrollment and replacement under the
    /// same lock as discovery, publication and explicit commands.
    #[must_use]
    pub fn tasmota(plug: Tasmota, authority: Arc<dyn Authority>) -> (Self, Arc<Tasmota>) {
        let plug = Arc::new(plug);
        let refresh = Self {
            source: Source::Tasmota(plug.clone(), authority),
            selected: HashMap::new(),
        };
        (refresh, plug)
    }

    /// Registration callback for Machines. Does not start a worker.
    #[must_use]
    pub fn machines(&self, bindings: Arc<dyn BindingOwner>) -> (DeviceGrant, Devices) {
        match &self.source {
            Source::HomeAssistant(host) => {
                bind_device_host(ResourceOwner::Machines, host.clone(), bindings)
            }
            Source::Tasmota(plug, authority) => bind_devices(
                ResourceOwner::Machines,
                authority.clone(),
                plug.clone(),
                bindings,
            ),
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
    /// Channels with an in-flight write. Health is visible before they finish.
    pub pending: HashSet<Endpoint>,
    pub writes: HashMap<Endpoint, Result<WriteOutcome, DeviceError>>,
}

/// Dropping the last sender requests shutdown without cancelling a pending
/// submission. Join it before replacing the connection or selected series.
pub struct PowerMonitor {
    task: JoinHandle<Result<PowerRefresh, tokio::task::JoinError>>,
    wake: watch::Sender<()>,
    latest: watch::Receiver<Option<Refresh>>,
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
    /// Inspect `PowerRefresh::unresolved` on the returned owner: a completed
    /// submission may have been refused rather than committed.
    ///
    /// # Errors
    /// Reports an interrupted worker rather than claiming a clean shutdown.
    pub async fn shutdown(self) -> Result<PowerRefresh, tokio::task::JoinError> {
        drop(self.wake);
        self.task.await?
    }
}
