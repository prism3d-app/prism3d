//! One optional, Host-owned Matter enrollment through a private matter.js
//! controller. Domains receive only the shared `Devices` port.

mod controller;
mod enrollment;
mod lifecycle;
mod subscription;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Capability, Catalog, Channel, DeviceError, Endpoint, Freshness, Operation, Provider,
            Sample, SourceHold, SwitchCommand, SwitchOutcome, SwitchState, Target,
        },
    },
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use serde_json::json;
use tokio::{
    sync::{Mutex, OwnedMutexGuard, OwnedRwLockReadGuard, RwLock},
    task::JoinHandle,
    time::timeout,
};

pub use controller::Fabric;
use controller::{Controller, DEADLINE, Session};
pub use enrollment::{Access, Enrollment, Pairing};
pub use lifecycle::{ChangeError, Retirement};
use subscription::Live;

// Give the controller less time than the WebSocket deadline to report
// the outcome of an On/Off interaction.
const COMMAND_TIMEOUT_MS: u32 = 3000;

/// Host-issued opaque keys. Persist with the reviewed enrollment; never
/// allocate these from the controller's node numbers or display labels.
#[derive(Clone, Copy, PartialEq, Eq)]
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

    fn catalog(self, roles: impl Iterator<Item = Capability>) -> Result<Catalog, DeviceError> {
        Catalog::new(
            self.version,
            self.generation,
            roles.map(|role| self.target(role).endpoint.channel),
        )
    }
}

struct Clock {
    wall: Box<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    latest: std::sync::Mutex<DateTime<Utc>>,
}

impl Clock {
    fn now(&self) -> DateTime<Utc> {
        self.read().1
    }

    fn read(&self) -> (DateTime<Utc>, DateTime<Utc>) {
        let wall = (self.wall)();
        let mut latest = self
            .latest
            .lock()
            .expect("only UTC comparison holds the clock lock");
        *latest = wall.max(*latest);
        (wall, *latest)
    }
}

/// Keep one instance for the lifetime of the source. No I/O until a Host
/// enrollment operation or explicit configuration.
pub struct Matter {
    controller: Arc<Controller>,
    active: Arc<RwLock<Option<Active>>>,
    clock: Arc<Clock>,
}

struct Active {
    registration: Registration,
    enrollment: Arc<Enrollment>,
    live: Arc<Mutex<Live>>,
    worker: JoinHandle<()>,
}

impl Drop for Active {
    fn drop(&mut self) {
        // Only a listener and idempotent reads run here. A handoff owns
        // the source fence separately, so it cannot be aborted by removal.
        self.worker.abort();
    }
}

impl Matter {
    /// Pin the independently established identity of the local fabric.
    #[must_use]
    pub fn new(fabric: Fabric) -> Self {
        Self {
            controller: Controller::new(fabric),
            active: Arc::default(),
            clock: Arc::new(Clock {
                wall: Box::new(Utc::now),
                latest: std::sync::Mutex::new(DateTime::<Utc>::MIN_UTC),
            }),
        }
    }

    async fn source(&self) -> Result<OwnedRwLockReadGuard<Option<Active>>, DeviceError> {
        let guard = timeout(DEADLINE, self.active.clone().read_owned())
            .await
            .or(Err(DeviceError::Unavailable))?;
        Ok(guard)
    }
}

impl Active {
    async fn snapshot(&self) -> Result<OwnedMutexGuard<Live>, DeviceError> {
        let live = timeout(DEADLINE, self.live.clone().lock_owned())
            .await
            .or(Err(DeviceError::Unavailable))?;
        if let Some(error) = live.blocked {
            return Err(error);
        }
        if self.worker.is_finished() {
            return Err(DeviceError::Unavailable);
        }
        Ok(live)
    }
}

impl Provider for Matter {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async move {
            let guard = self.source().await?;
            let Some(active) = guard.as_ref() else {
                return Ok(None);
            };
            let live = active.snapshot().await?;
            if !live.online {
                return Err(DeviceError::Unavailable);
            }
            let now = self.clock.now();
            let fresh = live.samples.iter().filter_map(|(&role, sample)| {
                (sample.freshness(now) == Freshness::Fresh).then_some(role)
            });
            active.registration.catalog(fresh).map(Some)
        })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let guard = self.source().await?;
            let active = guard.as_ref().ok_or(DeviceError::SourceChanged)?;
            let live = active.snapshot().await?;
            let target = active.registration.target(endpoint.channel.capability);
            let catalog = active.registration.catalog(active.enrollment.roles())?;
            if target.endpoint != endpoint || !catalog.targets().any(|t| t == target) {
                return Err(DeviceError::SourceChanged);
            }
            Ok(Box::new(Held {
                controller: self.controller.clone(),
                enrollment: active.enrollment.clone(),
                source: guard,
                live,
                target,
                catalog,
                clock: self.clock.clone(),
            }) as Box<dyn SourceHold>)
        })
    }
}

struct Held {
    controller: Arc<Controller>,
    enrollment: Arc<Enrollment>,
    source: OwnedRwLockReadGuard<Option<Active>>,
    live: OwnedMutexGuard<Live>,
    target: Target,
    catalog: Catalog,
    clock: Arc<Clock>,
}

impl Held {
    async fn verify(&self, previous: Sample) -> Result<Session, DeviceError> {
        let mut session = self.controller.open().await?;
        let attributes = session.read(&self.enrollment.pairing).await?;
        self.enrollment.verify(&attributes)?;
        if self.enrollment.evidence(Capability::Switch, &attributes) != previous.evidence() {
            return Err(DeviceError::NotFresh);
        }
        Ok(session)
    }

    async fn send(
        self,
        mut session: Session,
        previous: Sample,
        requested: SwitchState,
        _fences: impl Send,
    ) -> Result<(Self, bool), DeviceError> {
        let name = match requested {
            SwitchState::On => "on",
            SwitchState::Off => "off",
        };
        let args = json!({
            "node_id":self.enrollment.pairing.node_id,
            "endpoint_id":self.enrollment.endpoint,
            "cluster_id":6,
            "command_name":name,
            "payload":{},
            "interaction_timeout_ms":COMMAND_TIMEOUT_MS
        });
        if previous.freshness(self.now()) != Freshness::Fresh {
            return Err(DeviceError::NotFresh);
        }
        // Reuse the verified session exactly once. Never reconnect or
        // interpret a transport error as proof that no action occurred.
        let reply = session.request("device_command", args, DEADLINE).await;
        Ok((self, matches!(reply, Ok(serde_json::Value::Null))))
    }
}

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.catalog
    }
    fn latest(&self) -> Option<Sample> {
        self.live
            .samples
            .get(&self.target.endpoint.channel.capability)
            .copied()
    }
    fn now(&self) -> DateTime<Utc> {
        self.clock.now()
    }
    fn into_publication(self: Box<Self>) -> Box<dyn Send> {
        Box::new(self.source)
    }

    fn set_switch<'a>(
        mut self: Box<Self>,
        command: SwitchCommand<'a>,
    ) -> Operation<'a, SwitchOutcome> {
        Box::pin(async move {
            let (target, requested, fences) = command.into_fenced_parts();
            if target != self.target || target.endpoint.channel.capability != Capability::Switch {
                return Err(DeviceError::SourceChanged);
            }
            // Invalidate before the first await. A cancelled caller or lost
            // reply needs evidence from a read started after this handoff.
            let previous = self
                .live
                .samples
                .remove(&Capability::Switch)
                .ok_or(DeviceError::NotFresh)?;
            self.live.epoch = uuid::Uuid::new_v4();
            let session = match self.verify(previous).await {
                Ok(session) => session,
                Err(error) => {
                    self.live.quarantine(error);
                    return Err(error);
                }
            };
            let Ok(result) = tokio::spawn(self.send(session, previous, requested, fences)).await
            else {
                return Ok(SwitchOutcome::Uncertain);
            };
            let (mut held, true) = result? else {
                return Ok(SwitchOutcome::Uncertain);
            };
            held.live.samples.insert(Capability::Switch, previous);
            Ok(SwitchOutcome::Acknowledged)
        })
    }
}
