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
            Operation, Provider, Sample, SourceHold, SwitchCommand, SwitchOutcome, Target,
        },
    },
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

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
}

impl Registration {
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

/// One source fence shared by polling, configuration and device operations.
pub struct Tasmota {
    state: Arc<Mutex<State>>,
}

struct State {
    registration: Registration,
    connection: Connection,
    purpose: Access,
    now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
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
            state: Arc::new(Mutex::new(State {
                registration,
                connection,
                purpose,
                now: Arc::new(Utc::now),
                slots: HashMap::new(),
                blocked: None,
            })),
        })
    }

    async fn lock(&self) -> Result<OwnedMutexGuard<State>, DeviceError> {
        // Allow an authentication check, status probe and command ahead of us. A stuck
        // publisher must not hold a request indefinitely.
        const WAIT: Duration = Duration::from_secs(10);
        tokio::time::timeout(WAIT, self.state.clone().lock_owned())
            .await
            .or(Err(DeviceError::Unavailable))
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
        let mut state = self.lock().await?;
        let old = state.registration;
        if old.version != expected || next.version.revision == old.version.revision {
            return Err(DeviceError::SourceChanged);
        }
        state.purpose.check(&connection)?;
        if next.generation == old.generation {
            state.rotate(next, &connection)?;
        } else {
            state.slots.clear();
            state.blocked = None;
        }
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
            let state = self.lock().await?;
            let kind = endpoint.channel.capability;
            let catalog = state.catalog()?;
            if endpoint != state.registration.target(kind).endpoint
                || !state.slots.contains_key(&kind)
            {
                return Err(DeviceError::SourceChanged);
            }
            let hold: Box<dyn SourceHold> = Box::new(Held {
                state,
                catalog,
                kind,
            });
            Ok(hold)
        })
    }
}

impl State {
    fn rotate(&mut self, next: Registration, connection: &Connection) -> Result<(), DeviceError> {
        // Within a generation only the credential revision may change.
        let mut rotated = self.registration;
        rotated.version.revision = next.version.revision;
        if rotated != next || !connection.same_device(&self.connection) {
            return Err(DeviceError::SourceChanged);
        }
        for (&kind, slot) in &mut self.slots {
            *slot = Current::new(next.target(kind));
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
    state: OwnedMutexGuard<State>,
    catalog: Catalog,
    kind: Capability,
}

impl SourceHold for Held {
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
            let (target, requested) = command.into_parts();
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
            if report.relay.is_none()
                || Evidence::Switch(report.relay) != previous.evidence()
                || previous.freshness(self.now()) != Freshness::Fresh
            {
                return Err(DeviceError::NotFresh);
            }
            if self.state.connection.switch(requested).await {
                // An acknowledgement does not change the observed value or age.
                self.state.slots.insert(self.kind, old);
                Ok(SwitchOutcome::Acknowledged)
            } else {
                Ok(SwitchOutcome::Uncertain)
            }
        })
    }
}
