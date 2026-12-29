//! Host adapter for one explicitly enrolled Tasmota HTTP device. The release
//! keeps the connection and polling handle; domains receive only `Devices`.

mod http;
mod projection;
#[cfg(test)]
mod tests;

use std::{collections::HashMap, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Capability, Catalog, Channel, Current, DeviceError, Endpoint, Evidence, Freshness,
            Operation, Provider, Sample, SourceHold, SwitchCommand, SwitchOutcome, SwitchState,
            Target,
        },
    },
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use tokio::sync::{Mutex, OwnedMutexGuard, OwnedRwLockReadGuard, RwLock};

pub use http::Connection;
pub use projection::Poll;

/// Opaque IDs persisted by Host. One physical channel has independent
/// capabilities; neither a name nor an IP address is an identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Registration {
    pub version: SourceVersion,
    pub generation: SourceGeneration,
    pub device: DeviceId,
    pub channel: ChannelId,
    /// Persist this alongside the IDs, never a live value or freshness deadline.
    pub enrolled: Enrolled,
}

/// Verified roles for one generation. Start a new, unprobed device with
/// `Enrolled::default()`. Only the trusted Host may restore this record.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Enrolled {
    power: bool,
    energy: bool,
    relay: bool,
}

impl Registration {
    fn slots(self, purpose: Access) -> Result<HashMap<Capability, Current>, DeviceError> {
        if self.enrolled.relay && purpose != Access::DedicatedOutlet {
            return Err(DeviceError::Forbidden);
        }
        let mut slots = HashMap::new();
        for (kind, enrolled) in [
            (Capability::Power, self.enrolled.power),
            (Capability::Energy, self.enrolled.energy),
            (Capability::Switch, self.enrolled.relay),
        ] {
            if enrolled {
                slots.insert(kind, Current::new(self.target(kind)));
            }
        }
        Ok(slots)
    }

    fn target(self, capability: Capability) -> Target {
        Target {
            endpoint: Endpoint {
                source: self.version.source,
                generation: self.generation,
                channel: Channel {
                    device: self.device,
                    capability,
                    id: self.channel,
                },
            },
            revision: self.version.revision,
        }
    }
}

/// Switching is opt-in even when the firmware reports a relay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Monitor,
    DedicatedOutlet,
}

impl Access {
    fn check(self, connection: &Connection) -> Result<(), DeviceError> {
        if self == Self::DedicatedOutlet && !connection.has_password() {
            return Err(DeviceError::Forbidden);
        }
        Ok(())
    }
}

/// Replacing a source needs both locks, in this order. Publication keeps the
/// revision stable but must not exclude another poll or independent channel.
pub struct Tasmota {
    revision: Arc<RwLock<()>>,
    state: Arc<Mutex<State>>,
}

#[cfg(feature = "power-fixture")]
impl Tasmota {
    /// Exercise the real HTTP adapter against an ephemeral loopback peer.
    #[doc(hidden)]
    pub async fn loopback_meter(
        registration: Registration,
        port: u16,
        mac: &str,
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    ) -> Self {
        let connection = Connection::loopback(port, mac, None);
        let meter = Self::new(registration, connection, Access::Monitor).unwrap();
        meter.state.lock().await.now = clock;
        meter
    }
}

// Allow an authentication check, status probe and command ahead of us.
const WAIT: Duration = Duration::from_secs(10);

struct State {
    registration: Registration,
    connection: Connection,
    purpose: Access,
    now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    // Per generation, independent of whether any channel had a value or
    // the last switch sample was consumed by a command.
    last_poll: Option<DateTime<Utc>>,
    slots: HashMap<Capability, Current>,
    // Conflicting identity cannot be repaired by another successful poll.
    blocked: Option<DeviceError>,
}

impl Tasmota {
    /// Construct an optional adapter without contacting the device. A
    /// release without this connection need not instantiate the adapter.
    ///
    /// # Errors
    /// A controllable outlet requires a configured web password.
    pub fn new(
        registration: Registration,
        connection: Connection,
        purpose: Access,
    ) -> Result<Self, DeviceError> {
        purpose.check(&connection)?;
        Ok(Self {
            revision: Arc::default(),
            state: Arc::new(Mutex::new(State {
                registration,
                connection,
                purpose,
                now: Arc::new(Utc::now),
                last_poll: None,
                slots: registration.slots(purpose)?,
                blocked: None,
            })),
        })
    }

    async fn lock(&self) -> Result<OwnedMutexGuard<State>, DeviceError> {
        tokio::time::timeout(WAIT, self.state.clone().lock_owned())
            .await
            .or(Err(DeviceError::Unavailable))
    }

    /// Capture the registration to save with the Host connection before
    /// admitting a binding. Keep previously verified roles during outages.
    ///
    /// # Errors
    /// Refuses a quarantined connection or an unavailable source fence.
    pub async fn registration(&self) -> Result<Registration, DeviceError> {
        let state = self.lock().await?;
        if let Some(error) = state.blocked {
            return Err(error);
        }
        Ok(state.enrollment())
    }

    /// Apply a verified Host change through the same fence as `hold`.
    /// Rotation preserves the channels but discards prior observations.
    /// Replacement requires an explicitly new namespace.
    ///
    /// # Errors
    /// Refuses a stale edit, an identity change masquerading as a rotation
    /// or an unauthenticated outlet.
    pub async fn replace(
        &self,
        expected: SourceVersion,
        next: Registration,
        connection: Connection,
    ) -> Result<(), DeviceError> {
        let _revision = tokio::time::timeout(WAIT, self.revision.write())
            .await
            .or(Err(DeviceError::Unavailable))?;
        let mut state = self.lock().await?;
        let old = state.registration;
        if old.version != expected || next.version.revision == old.version.revision {
            return Err(DeviceError::SourceChanged);
        }
        state.purpose.check(&connection)?;
        let slots = next.slots(state.purpose)?;
        if next.generation == old.generation {
            state.check_rotation(next, &connection)?;
        } else {
            state.last_poll = None;
            state.blocked = None;
        }
        state.slots = slots;
        state.registration = next;
        state.connection = connection;
        Ok(())
    }

    /// Collect one correlated report for all consumers. Keep the returned
    /// outage evidence on a failed request; never substitute a previous value.
    ///
    /// # Errors
    /// Refuses a lock timeout or time regression. Check `Poll::status` for
    /// transport and identity errors.
    pub async fn poll(&self) -> Result<Poll, DeviceError> {
        self.lock().await?.poll().await
    }
}

impl Provider for Tasmota {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async move {
            let mut state = self.lock().await?;
            let poll = state.poll().await?;
            poll.status()?;
            let ids = state.registration;
            let now = (state.now)();
            let channels = poll
                .samples()
                .iter()
                .filter(|s| s.freshness(now) == Freshness::Fresh)
                .map(|s| s.target().endpoint.channel);
            Catalog::new(ids.version, ids.generation, channels).map(Some)
        })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let revision = tokio::time::timeout(WAIT, self.revision.clone().read_owned())
                .await
                .or(Err(DeviceError::Unavailable))?;
            let state = self.lock().await?;
            let kind = endpoint.channel.capability;
            let catalog = state.catalog()?;
            if endpoint != state.registration.target(kind).endpoint
                || !state.slots.contains_key(&kind)
            {
                return Err(DeviceError::SourceChanged);
            }
            let hold: Box<dyn SourceHold> = Box::new(Held {
                revision,
                state,
                catalog,
                kind,
            });
            Ok(hold)
        })
    }
}

impl State {
    fn enrollment(&self) -> Registration {
        Registration {
            enrolled: Enrolled {
                power: self.slots.contains_key(&Capability::Power),
                energy: self.slots.contains_key(&Capability::Energy),
                relay: self.slots.contains_key(&Capability::Switch),
            },
            ..self.registration
        }
    }

    fn check_rotation(
        &self,
        next: Registration,
        connection: &Connection,
    ) -> Result<(), DeviceError> {
        // Within a generation only the credential revision may change.
        let mut rotated = self.enrollment();
        rotated.version.revision = next.version.revision;
        if rotated != next || !connection.same_device(&self.connection) {
            return Err(DeviceError::SourceChanged);
        }
        Ok(())
    }

    fn catalog(&self) -> Result<Catalog, DeviceError> {
        if let Some(error) = self.blocked {
            return Err(error);
        }
        let ids = self.registration;
        Catalog::new(
            ids.version,
            ids.generation,
            self.slots
                .keys()
                .map(|&kind| ids.target(kind).endpoint.channel),
        )
    }
}

struct Held {
    revision: OwnedRwLockReadGuard<()>,
    state: OwnedMutexGuard<State>,
    catalog: Catalog,
    kind: Capability,
}

impl Held {
    async fn handoff(
        self,
        previous: Sample,
        requested: SwitchState,
        _fences: impl Send,
    ) -> Result<(Self, bool), DeviceError> {
        // Check at the wire, not before scheduling the task.
        if previous.freshness(self.now()) != Freshness::Fresh {
            return Err(DeviceError::NotFresh);
        }
        let acknowledged = self.state.connection.switch(requested).await;
        Ok((self, acknowledged))
    }
}

impl SourceHold for Held {
    fn into_publication(self: Box<Self>) -> Box<dyn Send> {
        Box::new(self.revision)
    }

    fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    fn latest(&self) -> Option<Sample> {
        self.state.slots.get(&self.kind)?.latest()
    }

    fn now(&self) -> DateTime<Utc> {
        (self.state.now)()
    }

    fn set_switch<'a>(
        mut self: Box<Self>,
        command: SwitchCommand<'a>,
    ) -> Operation<'a, SwitchOutcome> {
        Box::pin(async move {
            let (target, requested, fences) = command.into_fenced_parts();
            if self.kind != Capability::Switch
                || self.state.purpose != Access::DedicatedOutlet
                || self.state.registration.target(self.kind) != target
            {
                return Err(DeviceError::SourceChanged);
            }
            // Clear the live switch slot before the first await. Cancellation,
            // a failed verification or an uncertain send requires a new poll.
            let old = self
                .state
                .slots
                .insert(self.kind, Current::new(target))
                .ok_or(DeviceError::NotFresh)?;
            let previous = old.latest().ok_or(DeviceError::NotFresh)?;
            self.state.connection.require_authentication().await?;
            let report = self.state.probe().await?;
            if report.relay.is_none() || Evidence::Switch(report.relay) != previous.evidence() {
                return Err(DeviceError::NotFresh);
            }
            // Only the bounded wire operation survives cancellation. Until
            // this point dropping the request prevents the send entirely.
            let handoff = tokio::spawn(self.handoff(previous, requested, fences));
            let Ok(completed) = handoff.await else {
                return Ok(SwitchOutcome::Uncertain);
            };
            let (mut held, true) = completed? else {
                return Ok(SwitchOutcome::Uncertain);
            };
            // Only a caller receiving a definitive reply keeps the original
            // sample. The acknowledgement is not a new observation.
            let kind = held.kind;
            held.state.slots.insert(kind, old);
            Ok(SwitchOutcome::Acknowledged)
        })
    }
}
