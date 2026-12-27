use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use prism3d_contracts::host::devices_v1::{
    Capability, Catalog, Current, DeviceError, Endpoint, Evidence, Operation, Provider, Sample,
    SourceHold, SwitchCommand, SwitchOutcome, SwitchState, Target,
};
use prism3d_contracts::observations::measurements_v1::{Reading, Unit};
use uuid::Uuid;

use super::conformance::{Event, Fixture, at, source, target, watts};

pub struct Adapter(pub Arc<Mutex<Peer>>);

enum Fault {
    None,
    Duplicate,
    ChangedOwner,
    LostReply,
}

pub struct Peer {
    pub selected: Target,
    pub slot: Current,
    pub second: i64,
    pub configured: bool,
    pub held: bool,
    pub before_snapshot: Option<Box<dyn FnOnce() + Send>>,
    fault: Fault,
    sent: Vec<(Target, SwitchState)>,
}

impl Adapter {
    pub fn new(capability: Capability) -> Self {
        let initial = if capability == Capability::Switch {
            Evidence::Switch(Some(SwitchState::Off))
        } else {
            watts(42.0)
        };
        Self::with_reading(capability, initial)
    }

    pub fn with_reading(capability: Capability, initial: Evidence) -> Self {
        let selected = target(capability);
        let mut peer = Peer {
            selected,
            slot: Current::new(selected),
            second: 20,
            configured: true,
            held: false,
            before_snapshot: None,
            fault: Fault::None,
            sent: vec![],
        };
        peer.report(20, initial).unwrap();
        Self(Arc::new(Mutex::new(peer)))
    }
}

impl Peer {
    fn discover(&mut self) -> Result<Option<Catalog>, DeviceError> {
        if let Some(change) = self.before_snapshot.take() {
            change();
        }
        if !self.configured {
            return Ok(None);
        }
        let mut version = source();
        version.revision = self.selected.revision;
        let endpoint = self.selected.endpoint;
        let mut channels = vec![endpoint.channel];
        if matches!(self.fault, Fault::Duplicate) {
            channels.push(endpoint.channel);
        }
        Catalog::new(version, endpoint.generation, channels).map(Some)
    }

    pub fn report(&mut self, second: u32, evidence: Evidence) -> Result<(), DeviceError> {
        let sample = Sample::new(
            self.selected,
            Uuid::from_u128(second.into()).into(),
            at(second.into()),
            at(i64::from(second) + 5),
            evidence,
        )?;
        self.slot.update(sample)?;
        self.second = second.into();
        Ok(())
    }
}

impl Fixture for Adapter {
    async fn event(&self, event: Event) {
        let mut peer = self.0.lock().unwrap();
        assert!(!peer.held);
        let switch = peer.selected.endpoint.channel.capability == Capability::Switch;
        match event {
            Event::RotateCredentials => {
                peer.selected.revision = Uuid::from_u128(21).into();
                peer.slot = Current::new(peer.selected);
            }
            Event::ReplaceGeneration => {
                peer.selected.endpoint.generation = Uuid::from_u128(22).into();
                peer.slot = Current::new(peer.selected);
            }
            Event::DuplicateDiscovery => peer.fault = Fault::Duplicate,
            Event::Disconnect => {
                let outage = if switch {
                    Evidence::Switch(None)
                } else {
                    Evidence::Measurement {
                        unit: Unit::Watts,
                        reading: Reading::Unavailable,
                    }
                };
                peer.report(30, outage).unwrap();
            }
            Event::LateReport => {
                assert_eq!(peer.report(25, watts(42.0)), Err(DeviceError::NotFresh))
            }
            Event::Reconnect => {
                let live = if switch {
                    Evidence::Switch(Some(SwitchState::On))
                } else {
                    watts(0.0)
                };
                peer.report(40, live).unwrap();
            }
            Event::LoseReply => peer.fault = Fault::LostReply,
            Event::ChangeSwitchOwner => peer.fault = Fault::ChangedOwner,
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.0.lock().unwrap().sent.clone()
    }
}

impl Provider for Adapter {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { self.0.lock().unwrap().discover() })
    }

    fn hold(&self, _: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async {
            let mut peer = self.0.lock().unwrap();
            if peer.held {
                return Err(DeviceError::Unavailable);
            }
            let catalog = peer.discover()?.ok_or(DeviceError::SourceChanged)?;
            peer.held = true;
            let guard: Box<dyn SourceHold> = Box::new(Guard {
                catalog,
                peer: self.0.clone(),
            });
            Ok(guard)
        })
    }
}

struct Guard {
    catalog: Catalog,
    peer: Arc<Mutex<Peer>>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.peer.lock().unwrap().held = false;
    }
}

impl SourceHold for Guard {
    fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    fn latest(&self) -> Option<Sample> {
        self.peer.lock().unwrap().slot.latest()
    }

    fn now(&self) -> DateTime<Utc> {
        at(self.peer.lock().unwrap().second)
    }

    fn set_switch<'a>(self: Box<Self>, command: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        Box::pin(async move {
            let (target, state) = command.into_parts();
            let mut peer = self.peer.lock().unwrap();
            if matches!(peer.fault, Fault::ChangedOwner) || peer.selected != target {
                return Err(DeviceError::SourceChanged);
            }
            peer.sent.push((target, state));
            if matches!(peer.fault, Fault::LostReply) {
                Ok(SwitchOutcome::Uncertain)
            } else {
                Ok(SwitchOutcome::Acknowledged)
            }
        })
    }
}
