//! Retained and live messages follow the same observation-time rules. The
//! broker may deliver a reading before its heartbeat, even across reconnect.

use std::collections::HashMap;

use chrono::TimeDelta;
use prism3d_contracts::{
    host::devices_v1::{Channel, Current, Evidence, Freshness, Target},
    observations::measurements_v1::Reading,
};
use rumqttc::{Publish, QoS};
use uuid::Uuid;

use super::{Catalog, DateTime, DeviceError, Endpoint, Registration, Sample, Utc, payload};

// Both senders must report at least every 30s. Allow three missed reports.
const VALID_FOR: TimeDelta = TimeDelta::seconds(90);

pub(super) struct Live {
    pub(super) connected: bool,
    online: Option<DateTime<Utc>>,
    // Offline wins ties. Even a new heartbeat cannot resurrect a sample
    // from before a disconnect or an expired availability interval.
    outage: Option<DateTime<Utc>>,
    retired: Option<DateTime<Utc>>,
    slots: HashMap<Channel, Slot>,
}

struct Slot {
    current: Current,
    ambiguous: bool,
}

impl Live {
    pub(super) fn new(registration: &Registration) -> Self {
        let slots = registration
            .channels
            .values()
            .map(|&channel| {
                let current = Current::new(registration.target(channel));
                (
                    channel,
                    Slot {
                        current,
                        ambiguous: false,
                    },
                )
            })
            .collect();
        Self {
            connected: false,
            online: None,
            outage: None,
            retired: None,
            slots,
        }
    }

    pub(super) fn retire_previous(&mut self, previous: &Self, now: DateTime<Utc>) {
        // A backwards Host clock must not make a previously accepted
        // timestamp eligible again, even after successive rotations.
        let last = previous
            .slots
            .values()
            .filter_map(|slot| slot.current.latest())
            .map(|sample| sample.observed_at())
            .max();
        self.retired = Some(now)
            .max(previous.retired)
            .max(previous.outage)
            .max(previous.online)
            .max(last);
    }

    pub(super) fn connect(
        &mut self,
        registration: &Registration,
        early: Vec<Publish>,
        now: DateTime<Utc>,
    ) {
        self.connected = true;
        for report in early {
            self.receive(registration, &report, now);
        }
    }

    pub(super) fn disconnected(&mut self, now: DateTime<Utc>) {
        if self.connected || self.outage.is_none() {
            self.offline(now);
        }
        self.connected = false;
    }

    fn offline(&mut self, at: DateTime<Utc>) {
        self.outage = self.outage.max(Some(at));
        self.online = None;
    }

    fn expired(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let deadline = self.online?.checked_add_signed(VALID_FOR)?;
        (now >= deadline).then_some(deadline)
    }

    fn accepts(&self, at: DateTime<Utc>) -> bool {
        self.retired
            .max(self.outage)
            .is_none_or(|barrier| at > barrier)
    }

    fn heartbeat(&mut self, bytes: &[u8], now: DateTime<Utc>) {
        let Ok((at, online)) = payload::availability(bytes, now) else {
            self.offline(now);
            return;
        };
        if !self.accepts(at) || self.online.is_some_and(|latest| latest > at) {
            return;
        }
        if online {
            self.online = Some(at);
        } else {
            self.offline(at);
        }
    }

    pub(super) fn receive(
        &mut self,
        registration: &Registration,
        packet: &Publish,
        now: DateTime<Utc>,
    ) {
        if let Some(expired) = self.expired(now) {
            self.offline(expired);
        }
        if packet.qos != QoS::AtMostOnce {
            self.offline(now);
            return;
        }
        if packet.topic == registration.availability {
            self.heartbeat(&packet.payload, now);
            return;
        }
        // A broker is not trusted to enforce exact filters on our behalf.
        let Some(&channel) = registration.channels.get(&packet.topic) else {
            return;
        };
        let target = registration.target(channel);
        let sample = match payload::measurement(channel.capability, &packet.payload, now) {
            Ok((at, evidence)) if self.accepts(at) => sample(target, at, evidence),
            Ok(_) => return,
            Err(_) => unavailable(target, now),
        };
        if let Some(slot) = self.slots.get_mut(&channel) {
            slot.record(sample);
        }
    }

    fn visible(&self, target: Target, now: DateTime<Utc>) -> Result<Option<Sample>, DeviceError> {
        let slot = self
            .slots
            .get(&target.endpoint.channel)
            .ok_or(DeviceError::SourceChanged)?;
        if slot.ambiguous {
            return Err(DeviceError::Ambiguous);
        }
        let latest = slot.current.latest();
        let expired = self.expired(now);
        let gap = self.outage.max(expired);
        let online = self.connected && self.online.is_some_and(|at| at <= now) && expired.is_none();
        if online
            && let Some(sample) = latest
            && gap.is_none_or(|at| sample.observed_at() > at)
        {
            return Ok(Some(sample));
        }
        gap.map(|at| unavailable(target, at)).transpose()
    }

    pub(super) fn discover(
        &self,
        registration: &Registration,
        now: DateTime<Utc>,
    ) -> Result<Catalog, DeviceError> {
        if !self.connected {
            return Err(DeviceError::Unavailable);
        }
        let mut fresh = Vec::new();
        for &channel in registration.channels.values() {
            if self
                .visible(registration.target(channel), now)?
                .is_some_and(|s| s.freshness(now) == Freshness::Fresh)
            {
                fresh.push(channel);
            }
        }
        Catalog::new(registration.version, registration.generation, fresh)
    }

    pub(super) fn snapshot(
        &self,
        registration: &Registration,
        endpoint: Endpoint,
        now: DateTime<Utc>,
    ) -> Result<(Catalog, Option<Sample>), DeviceError> {
        let target = registration.target(endpoint.channel);
        if target.endpoint != endpoint {
            return Err(DeviceError::SourceChanged);
        }
        let sample = self.visible(target, now)?;
        let catalog = Catalog::new(
            registration.version,
            registration.generation,
            self.slots.keys().copied(),
        )?;
        Ok((catalog, sample))
    }
}

impl Slot {
    fn record(&mut self, next: Result<Sample, DeviceError>) {
        let Ok(next) = next else {
            self.ambiguous = true;
            return;
        };
        let newer = self
            .current
            .latest()
            .is_none_or(|last| next.observed_at() > last.observed_at());
        match self.current.update(next) {
            Ok(()) if newer => self.ambiguous = false,
            // A repeated report never advances a high-water mark and
            // cannot clear two incompatible claims at the same timestamp.
            Ok(()) | Err(DeviceError::NotFresh) => {}
            Err(_) => self.ambiguous = true,
        }
    }
}

fn unavailable(target: Target, at: DateTime<Utc>) -> Result<Sample, DeviceError> {
    let unit = target
        .endpoint
        .series()
        .ok_or(DeviceError::Unsupported)?
        .capability
        .unit();
    sample(
        target,
        at,
        Evidence::Measurement {
            unit,
            reading: Reading::Unavailable,
        },
    )
}

fn sample(target: Target, at: DateTime<Utc>, evidence: Evidence) -> Result<Sample, DeviceError> {
    // IDs are scoped by series. A sensor produces one value per instant;
    // an explicit outage at that instant is a distinct observation.
    let outage = matches!(
        evidence,
        Evidence::Measurement {
            reading: Reading::Unavailable,
            ..
        }
    );
    let identity = format!(
        "{}:{}/{}",
        at.timestamp(),
        at.timestamp_subsec_nanos(),
        outage
    );
    let id = Uuid::new_v5(&target.endpoint.channel.id.into(), identity.as_bytes());
    let until = at
        .checked_add_signed(VALID_FOR)
        .ok_or(DeviceError::InvalidReading)?;
    Sample::new(target, id.into(), at, until, evidence)
}
