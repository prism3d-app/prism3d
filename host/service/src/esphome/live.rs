//! ESPHome state packets have no observation timestamp. Use Host receipt
//! time only for live reports, never the bootstrapping state on subscribe.

use std::collections::HashMap;

use chrono::TimeDelta;
use esphome_client::types::SensorStateResponse;
use prism3d_contracts::{
    host::devices_v1::{Channel, Current, Evidence, Freshness, Target},
    observations::measurements_v1::{Quality, Reading, Unit},
};
use uuid::Uuid;

use super::{
    Catalog, DateTime, DeviceError, Endpoint, Registration, Sample, Utc, registration::Route,
};
use crate::device_measurement::{Time, normalize};

// Allow three missed 30-second reports. A pong never extends a sample.
const VALID_FOR: TimeDelta = TimeDelta::seconds(90);

pub(super) struct Live {
    pub(super) status: Result<(), DeviceError>,
    slots: HashMap<Channel, Slot>,
}

struct Slot {
    target: Target,
    unit: Unit,
    initial: bool,
    current: Current,
}

impl Live {
    pub(super) fn new(registration: &Registration) -> Self {
        let slots = registration
            .routes
            .values()
            .map(|route| {
                let target = registration.target(route.channel);
                let unit = target
                    .endpoint
                    .series()
                    .expect("only measurements are enrolled")
                    .capability
                    .unit();
                (
                    route.channel,
                    Slot {
                        target,
                        unit,
                        initial: true,
                        current: Current::new(target),
                    },
                )
            })
            .collect();
        Self {
            status: Err(DeviceError::Unavailable),
            slots,
        }
    }

    pub(super) fn connected(&mut self) {
        self.status = Ok(());
        for slot in self.slots.values_mut() {
            slot.initial = true;
        }
    }

    pub(super) fn offline(&mut self, reason: DeviceError, now: DateTime<Utc>) {
        self.status = Err(reason);
        for slot in self.slots.values_mut() {
            let last = slot.current.latest();
            if last.is_some_and(|s| s.freshness(now) == Freshness::Unavailable) {
                continue;
            }
            slot.record(now, Reading::Unavailable);
        }
    }

    pub(super) fn report(&mut self, route: &Route, state: SensorStateResponse, time: Time) {
        let slot = self
            .slots
            .get_mut(&route.channel)
            .expect("enrolled channel has a live slot");
        let initial = std::mem::take(&mut slot.initial);
        let reading = match normalize(slot.unit, route.unit(), f64::from(state.state)) {
            Ok(value) if !state.missing_state => {
                if initial || time.wall < time.now {
                    return;
                }
                Reading::Available {
                    value,
                    target: None,
                    quality: Quality::Measured,
                }
            }
            _ => Reading::Unavailable,
        };
        slot.record(time.now, reading);
    }

    pub(super) fn check_identity(&self) -> Result<(), DeviceError> {
        match self.status {
            Err(error @ (DeviceError::SourceChanged | DeviceError::Ambiguous)) => Err(error),
            _ => Ok(()),
        }
    }

    pub(super) fn discover(
        &self,
        registration: &Registration,
        now: DateTime<Utc>,
    ) -> Result<Catalog, DeviceError> {
        self.status?;
        let fresh = self.slots.values().filter_map(|slot| {
            let sample = slot.current.latest()?;
            (sample.freshness(now) == Freshness::Fresh).then_some(slot.target.endpoint.channel)
        });
        Catalog::new(registration.version, registration.generation, fresh)
    }

    pub(super) fn snapshot(
        &self,
        registration: &Registration,
        endpoint: Endpoint,
    ) -> Result<(Catalog, Option<Sample>), DeviceError> {
        self.check_identity()?;
        let slot = self
            .slots
            .get(&endpoint.channel)
            .filter(|slot| slot.target.endpoint == endpoint)
            .ok_or(DeviceError::SourceChanged)?;
        let catalog = Catalog::new(
            registration.version,
            registration.generation,
            self.slots.keys().copied(),
        )?;
        Ok((catalog, slot.current.latest()))
    }
}

impl Slot {
    fn record(&mut self, at: DateTime<Utc>, reading: Reading) {
        let evidence = Evidence::Measurement {
            unit: self.unit,
            reading,
        };
        let until = at.checked_add_signed(VALID_FOR).unwrap_or(at);
        let sample = Sample::new(self.target, Uuid::new_v4().into(), at, until, evidence)
            .expect("the enrolled unit and normalized reading match the target");
        // Current rejects late evidence and gives outages precedence on ties.
        if let Err(error) = self.current.update(sample) {
            debug_assert_eq!(error, DeviceError::NotFresh);
        }
    }
}
