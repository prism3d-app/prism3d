//! Project only the samples the adapter validated together. Neither a
//! source hold nor coincident timestamps can correlate independent reads.

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::{DeviceError, Evidence, Freshness, Sample, SourceHold, Target},
    observations::{
        dryer_inputs_v1::{DryerInput, DryerInputScope, EnergyKwh, PowerReading, Watts},
        measurements_v1::{Quality, Reading, Series},
    },
};
use uuid::Uuid;

use super::{Batch, DryerError};

impl Batch {
    pub(super) fn verify_coverage(
        &self,
        scope: DryerInputScope,
        previous: Option<&Projection>,
    ) -> Result<(), DryerError> {
        if self.outages_lost
            || self.prior_outages.iter().any(|outage| {
                outage.target().endpoint.series() == Some(scope.binding().power().series)
                    && scope.contains(outage.observed_at())
                    && previous.is_none_or(|p| p.input.id() != Uuid::from(outage.id()).into())
            })
        {
            return Err(DryerError::UnscopedOutage);
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Projection {
    pub scope: DryerInputScope,
    pub input: DryerInput,
    power: Target,
    counter: Option<Target>,
}

impl Projection {
    pub(crate) fn capture(
        samples: &[Sample],
        at: DateTime<Utc>,
        scope: DryerInputScope,
    ) -> Result<Option<Self>, DeviceError> {
        let binding = scope.binding();
        let Some(power) = unique(samples, binding.power().series)? else {
            return Ok(None);
        };
        if !scope.contains(power.observed_at()) || power.freshness(at) == Freshness::Stale {
            return Ok(None);
        }
        let watts = measured(power)
            .map(Watts::try_new)
            .transpose()
            .or(Err(DeviceError::InvalidReading))?
            .map_or(PowerReading::Unavailable, PowerReading::Available);
        let counter = match binding.energy() {
            Some(meter) => unique(samples, meter.series)?,
            None => None,
        };
        // Core can return a freshly reported power value beside an older
        // counter. No provider-independent skew tolerance is established.
        let energy = counter
            .filter(|sample| {
                sample.target().revision == power.target().revision
                    && sample.observed_at() == power.observed_at()
                    && sample.freshness(at) == Freshness::Fresh
            })
            .and_then(measured)
            .map(EnergyKwh::try_new)
            .transpose()
            .or(Err(DeviceError::InvalidReading))?;
        let input = DryerInput::try_new(
            binding,
            Uuid::from(power.id()).into(),
            power.observed_at(),
            watts,
            energy,
        )
        .or(Err(DeviceError::InvalidReading))?;
        Ok(Some(Self {
            scope,
            input,
            power: power.target(),
            counter: counter.filter(|_| energy.is_some()).map(Sample::target),
        }))
    }

    pub(super) fn power(self) -> Target {
        self.power
    }

    pub(super) fn verify_repeat(self, next: Self) -> Result<(), DeviceError> {
        // A later energy-only report cannot amend a power ID, even while
        // the original submission is awaiting its receipt.
        if self.power != next.power
            || self.input.observed_at() != next.input.observed_at()
            || self.input.power() != next.input.power()
        {
            return Err(DeviceError::InvalidReading);
        }
        Ok(())
    }

    pub(crate) fn verify(self, source: &dyn SourceHold) -> Result<(), DeviceError> {
        for target in [Some(self.power), self.counter].into_iter().flatten() {
            if !source.catalog().targets().any(|t| t == target) {
                return Err(DeviceError::SourceChanged);
            }
        }
        Ok(())
    }
}

pub(super) fn unique(samples: &[Sample], series: Series) -> Result<Option<Sample>, DeviceError> {
    let mut matches = samples
        .iter()
        .filter(|s| s.target().endpoint.series() == Some(series));
    let first = matches.next().copied();
    if matches.next().is_some() {
        return Err(DeviceError::Ambiguous);
    }
    Ok(first)
}

fn measured(sample: Sample) -> Option<f64> {
    if let Evidence::Measurement {
        reading:
            Reading::Available {
                value,
                quality: Quality::Measured,
                ..
            },
        ..
    } = sample.evidence()
        && value.get() >= 0.0
    {
        return Some(value.get());
    }
    None
}
