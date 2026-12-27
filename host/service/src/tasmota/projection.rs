//! Normalize a whole HTTP response before changing live state. A detector
//! projection never combines unrelated polls or uses a cumulative kWh delta.

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    filament::sensor_bindings_v1::SensorBindingHold,
    host::devices_v1::{Capability, Current, DeviceError, Evidence, Sample, SourceHold},
    observations::{
        dryer_inputs_v1::{DryerInput, DryerInputScope, EnergyKwh, PowerReading, Watts},
        measurements_v1::{Finite, Quality, Reading, Unit},
    },
};
use uuid::Uuid;

use super::{Access, State, http::Report};

/// A snapshot for the trusted publisher. The diagnostics never contain the
/// device response, address or credentials.
#[derive(Debug)]
pub struct Poll {
    status: Result<(), DeviceError>,
    samples: Vec<Sample>,
}

impl Poll {
    /// Whether the peer answered with a verified report.
    ///
    /// # Errors
    /// A failed probe carries explicit outages for previously known roles.
    pub fn status(&self) -> Result<(), DeviceError> {
        self.status
    }

    /// One sample for each role, not one per assignment.
    pub fn samples(&self) -> &[Sample] {
        &self.samples
    }

    /// Project only assignments that survived the HTTP read unchanged.
    /// Retain the source and binding holds through the actual submission.
    ///
    /// # Errors
    /// Refuses another assignment, series or time interval. Missing optional
    /// energy never erases a usable power reading.
    pub fn dryer_input(
        &self,
        source: &dyn SourceHold,
        hold: &SensorBindingHold,
        scope: DryerInputScope,
    ) -> Result<DryerInput, DeviceError> {
        let binding = scope.binding();
        if !hold.unchanged().dryers().contains(&scope) {
            return Err(DeviceError::BindingChanged);
        }
        let power = self
            .samples
            .iter()
            .find(|s| s.target().endpoint.series() == Some(binding.power().series))
            .ok_or(DeviceError::SourceChanged)?;
        if !source.catalog().targets().any(|t| t == power.target()) {
            return Err(DeviceError::SourceChanged);
        }
        if !scope.contains(power.observed_at()) {
            return Err(DeviceError::BindingChanged);
        }
        let watts = match measured(power) {
            Some(value) => {
                PowerReading::Available(Watts::try_new(value).or(Err(DeviceError::InvalidReading))?)
            }
            None => PowerReading::Unavailable,
        };
        let counter = binding.energy().and_then(|energy| {
            self.samples
                .iter()
                .find(|s| s.target().endpoint.series() == Some(energy.series))
                .and_then(measured)
                .and_then(|value| EnergyKwh::try_new(value).ok())
        });
        DryerInput::try_new(
            binding,
            Uuid::from(power.id()).into(),
            power.observed_at(),
            watts,
            counter,
        )
        .or(Err(DeviceError::InvalidReading))
    }
}

fn measured(sample: &Sample) -> Option<f64> {
    match sample.evidence() {
        Evidence::Measurement {
            reading: Reading::Available { value, .. },
            ..
        } => Some(value.get()),
        Evidence::Measurement {
            reading: Reading::Unavailable,
            ..
        }
        | Evidence::Switch(_) => None,
    }
}

fn meter(unit: Unit, value: Option<f64>) -> Evidence {
    let reading = match value.filter(|v| *v >= 0.0).and_then(Finite::new) {
        Some(value) => Reading::Available {
            value,
            target: None,
            quality: Quality::Measured,
        },
        None => Reading::Unavailable,
    };
    Evidence::Measurement { unit, reading }
}

impl State {
    pub(super) async fn probe(&mut self) -> Result<Report, DeviceError> {
        if let Some(error) = self.blocked {
            return Err(error);
        }
        let result = self.connection.status().await;
        if let Err(error @ (DeviceError::SourceChanged | DeviceError::Ambiguous)) = result {
            self.blocked = Some(error);
        }
        result
    }

    pub(super) async fn poll(&mut self) -> Result<Poll, DeviceError> {
        let at = (self.now)();
        // A clock regression must not install even a new role from an old
        // response. One timestamp orders the entire projection.
        if self
            .slots
            .values()
            .filter_map(Current::latest)
            .any(|s| s.observed_at() >= at)
        {
            return Err(DeviceError::NotFresh);
        }
        let result = self.probe().await;
        let report = result.as_ref().ok();
        let watts = report.and_then(|s| s.watts);
        let energy = report.and_then(|s| s.kwh);
        let relay = report.and_then(|s| s.relay);
        let mut poll = Poll {
            status: result.map(|_| ()),
            samples: Vec::new(),
        };
        self.record(&mut poll, at, Capability::Power, meter(Unit::Watts, watts))?;
        self.record(
            &mut poll,
            at,
            Capability::Energy,
            meter(Unit::KilowattHours, energy),
        )?;
        if self.purpose == Access::DedicatedOutlet {
            self.record(&mut poll, at, Capability::Switch, Evidence::Switch(relay))?;
        }
        Ok(poll)
    }

    fn record(
        &mut self,
        poll: &mut Poll,
        at: DateTime<Utc>,
        kind: Capability,
        evidence: Evidence,
    ) -> Result<(), DeviceError> {
        // Two missed five-second polls make even a successful last reading stale.
        const FRESH: TimeDelta = TimeDelta::seconds(10);
        let target = self.registration.target(kind);
        if matches!(
            evidence,
            Evidence::Switch(None)
                | Evidence::Measurement {
                    reading: Reading::Unavailable,
                    ..
                }
        ) && !self.slots.contains_key(&kind)
        {
            return Ok(());
        }
        let sample = Sample::new(
            target,
            Uuid::new_v4().into(),
            at,
            at.checked_add_signed(FRESH)
                .ok_or(DeviceError::InvalidReading)?,
            evidence,
        )?;
        self.slots
            .entry(kind)
            .or_insert_with(|| Current::new(target))
            .update(sample)?;
        poll.samples.push(sample);
        Ok(())
    }
}
