//! One live slot per registry channel. Never refresh an observation's time
//! from a successful read of a quiet device.

use std::collections::HashMap;

use chrono::TimeDelta;
use prism3d_contracts::{
    host::devices_v1::{Capability, Channel, Current, Evidence},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use uuid::Uuid;

use super::{
    Catalog, DateTime, DeviceError, Endpoint, Sample, Snapshot, SourceGeneration, SourceVersion,
    SwitchState, Target, Utc,
};
use crate::{
    client::{self, registry::Report},
    devices::Kind,
};

// Three missed 30-second refreshes, as for existing place sensors.
const FRESH_FOR: TimeDelta = TimeDelta::seconds(90);

/// Registry result and evidence copied under one source fence. Only
/// `samples` were validated in the publisher's own request.
pub struct DevicePoll {
    pub catalog: Result<Catalog, DeviceError>,
    pub captured_at: DateTime<Utc>,
    pub samples: Vec<Sample>,
    /// Discovery and control have no pre-I/O assignment snapshot.
    pub prior_outages: Vec<Sample>,
    pub outages_lost: bool,
}

impl DevicePoll {
    pub(super) fn new(
        catalog: Result<Catalog, DeviceError>,
        captured_at: DateTime<Utc>,
        samples: Vec<Sample>,
    ) -> Self {
        Self {
            catalog,
            captured_at,
            samples,
            prior_outages: Vec::new(),
            outages_lost: false,
        }
    }
}

#[derive(Default)]
pub(super) struct Live {
    version: Option<SourceVersion>,
    verified: bool,
    // Do not relabel a previously observed state with a rotated credential.
    high_water: Option<DateTime<Utc>>,
    retired_through: Option<DateTime<Utc>>,
    slots: HashMap<Channel, Current>,
    invalid: Option<DeviceError>,
    deferred: Vec<Sample>,
    overflow: bool,
}

impl Live {
    pub(super) fn defer(&mut self, samples: Vec<Sample>) {
        // Bound unpublished meter outages even if there is no publisher.
        // Never displace an earlier outage or retain an available reading.
        const LIMIT: usize = 1024;
        for sample in samples.into_iter().filter(meter_outage) {
            if self.deferred.len() == LIMIT {
                self.overflow = true;
                break;
            }
            self.deferred.push(sample);
        }
    }

    pub(super) fn route(&mut self, poll: &mut DevicePoll, publishing: bool) {
        if publishing {
            poll.prior_outages = std::mem::take(&mut self.deferred);
            poll.outages_lost = std::mem::take(&mut self.overflow);
        } else {
            self.defer(std::mem::take(&mut poll.samples));
        }
    }

    fn select(&mut self, version: SourceVersion, generation: SourceGeneration) {
        if self.version == Some(version) {
            return;
        }
        self.verified = false;
        if self.version.is_some_and(|old| old.source == version.source) {
            self.retired_through = self.high_water;
            // Preserve identity, never old samples. Until the new credential
            // verifies the registry these keys cannot authorize an edit.
            for (&channel, slot) in &mut self.slots {
                *slot = Current::new(target(version, generation, channel));
            }
            self.invalid = Some(DeviceError::Unavailable);
        } else {
            // A replacement does not erase unpublished history. Its original
            // targets will still have to pass the publication fence.
            self.slots.clear();
            self.high_water = None;
            self.retired_through = None;
            self.invalid = None;
        }
        self.version = Some(version);
    }

    pub(super) fn refresh(
        &mut self,
        version: SourceVersion,
        generation: SourceGeneration,
        result: Result<Snapshot, DeviceError>,
        now: DateTime<Utc>,
        samples: &mut Vec<Sample>,
    ) -> Result<Catalog, DeviceError> {
        self.select(version, generation);
        // UTC can move backwards. Never retire less on the next rotation.
        self.high_water = self.high_water.max(Some(now));
        let snapshot = result.inspect_err(|&error| *samples = self.failed(error, now))?;
        let mut next = HashMap::new();
        for report in snapshot.reports() {
            let channel = channel(report);
            let target = target(version, generation, channel);
            let mut slot = self
                .slots
                .remove(&channel)
                .unwrap_or_else(|| Current::new(target));
            let input = sample(target, report, now)?;
            if self
                .retired_through
                .is_none_or(|old| input.observed_at() > old)
            {
                record(&mut slot, input, now, samples)?;
            }
            next.insert(channel, slot);
        }
        // A missing state is an outage, not removal or a new channel.
        for (channel, mut slot) in self.slots.drain() {
            if snapshot.silent(channel.device.into(), channel.id.into()) {
                samples.extend(disconnect(&mut slot, now)?);
                next.insert(channel, slot);
            }
        }
        self.slots = next;
        self.invalid = None;
        self.verified = true;
        Catalog::new(version, generation, self.slots.keys().copied())
    }

    pub(super) fn failed(&mut self, error: DeviceError, now: DateTime<Utc>) -> Vec<Sample> {
        self.high_water = self.high_water.max(Some(now));
        let mut samples = Vec::new();
        if error != DeviceError::Unavailable {
            self.invalid = Some(error);
        }
        for slot in self.slots.values_mut() {
            match disconnect(slot, now) {
                Ok(outage) => samples.extend(outage),
                Err(error) => self.invalid = Some(error),
            }
        }
        if self.invalid.is_some() {
            samples.clear();
        }
        samples
    }

    pub(super) fn retire(&mut self, channel: Channel) {
        self.slots.remove(&channel);
    }

    pub(super) fn switch_unavailable(&mut self, channel: Channel, now: DateTime<Utc>) {
        self.high_water = self.high_water.max(Some(now));
        if let Some(slot) = self.slots.get_mut(&channel)
            && let Err(error) = disconnect(slot, now)
        {
            self.invalid = Some(error);
        }
    }

    pub(super) fn catalog(
        &self,
        version: SourceVersion,
        endpoint: Endpoint,
    ) -> Result<Catalog, DeviceError> {
        if let Some(error) = self.invalid {
            return Err(error);
        }
        if self.version != Some(version) || !self.slots.contains_key(&endpoint.channel) {
            return Err(DeviceError::SourceChanged);
        }
        Catalog::new(version, endpoint.generation, self.slots.keys().copied())
    }

    pub(super) fn meter_catalog(
        &self,
        version: SourceVersion,
        endpoint: Endpoint,
    ) -> Result<Catalog, DeviceError> {
        // The caller has verified the saved source and generation. Before a
        // successful probe we cannot tell whether the channel was removed.
        if self.version != Some(version) || !self.verified {
            return Err(DeviceError::Unavailable);
        }
        self.catalog(version, endpoint)
    }

    pub(super) fn latest(&self, target: Target) -> Option<Sample> {
        self.slots
            .get(&target.endpoint.channel)?
            .latest()
            .filter(|sample| sample.target() == target)
    }
}

fn meter_outage(sample: &Sample) -> bool {
    matches!(
        sample.evidence(),
        Evidence::Measurement {
            unit: Unit::Watts | Unit::KilowattHours,
            reading: Reading::Unavailable,
        }
    )
}

fn target(version: SourceVersion, generation: SourceGeneration, channel: Channel) -> Target {
    Target {
        endpoint: Endpoint {
            source: version.source,
            generation,
            channel,
        },
        revision: version.revision,
    }
}

fn record(
    slot: &mut Current,
    input: Sample,
    now: DateTime<Utc>,
    samples: &mut Vec<Sample>,
) -> Result<(), DeviceError> {
    let accepted = match slot.update(input) {
        Ok(()) => input,
        // An older report did not update the slot. Its newer occupant
        // belongs to a different poll, even if another channel has that time.
        Err(DeviceError::NotFresh) => return Ok(()),
        // A changed retransmission is not a trusted reading.
        Err(DeviceError::InvalidReading) => {
            let lost = outage(input.target(), now)?;
            slot.update(lost)?;
            lost
        }
        Err(error) => return Err(error),
    };
    samples.push(accepted);
    Ok(())
}

fn disconnect(slot: &mut Current, now: DateTime<Utc>) -> Result<Option<Sample>, DeviceError> {
    // Even a previously unavailable device now has a later outage boundary.
    if let Some(previous) = slot.latest() {
        let lost = outage(previous.target(), now.max(previous.observed_at()))?;
        slot.update(lost)?;
        return Ok(Some(lost));
    }
    Ok(None)
}

pub(super) fn channel(report: &Report) -> Channel {
    Channel {
        device: report.device.into(),
        id: report.channel.into(),
        capability: match report.kind() {
            Kind::Power => Capability::Power,
            Kind::Energy => Capability::Energy,
            Kind::Humidity => Capability::RelativeHumidity,
            Kind::Temperature => Capability::Temperature,
            Kind::PlugState => Capability::Switch,
        },
    }
}

fn evidence(capability: Capability, report: Option<&Report>) -> Evidence {
    let unit = match capability {
        Capability::Switch => {
            return Evidence::Switch(report.and_then(Report::switch).map(|state| match state {
                client::SwitchState::On => SwitchState::On,
                client::SwitchState::Off => SwitchState::Off,
            }));
        }
        Capability::Temperature => Unit::Celsius,
        Capability::RelativeHumidity => Unit::Percent,
        Capability::Power => Unit::Watts,
        Capability::Energy => Unit::KilowattHours,
    };
    let value = report
        .and_then(Report::measurement)
        .and_then(|(value, scale)| {
            Finite::new(match scale.as_str() {
                "°F" => (value - 32.0) / 1.8,
                "K" => value - 273.15,
                _ => value,
            })
        });
    let reading = value.map_or(Reading::Unavailable, |value| Reading::Available {
        value,
        target: None,
        quality: Quality::Measured,
    });
    Evidence::Measurement { unit, reading }
}

pub(super) fn sample(
    target: Target,
    report: &Report,
    now: DateTime<Utc>,
) -> Result<Sample, DeviceError> {
    let Some(reported) = report.last_reported.as_deref() else {
        return outage(target, now);
    };
    let Ok(at) = reported.parse::<DateTime<Utc>>() else {
        return outage(target, now);
    };
    if at > now {
        return outage(target, now);
    }
    let value = evidence(target.endpoint.channel.capability, Some(report));
    observed(target, at, value)
}

fn outage(target: Target, at: DateTime<Utc>) -> Result<Sample, DeviceError> {
    observed(
        target,
        at,
        evidence(target.endpoint.channel.capability, None),
    )
}

fn observed(target: Target, at: DateTime<Utc>, value: Evidence) -> Result<Sample, DeviceError> {
    // Core has no per-report ID. Its report instant identifies the input
    // within this series. Distinguish an outage at the very same instant.
    let unavailable = matches!(
        value,
        Evidence::Switch(None)
            | Evidence::Measurement {
                reading: Reading::Unavailable,
                ..
            }
    );
    let name = format!("{at}:{unavailable}");
    let id = Uuid::new_v5(&target.endpoint.channel.id.into(), name.as_bytes());
    Sample::new(target, id.into(), at, at + FRESH_FOR, value)
}
