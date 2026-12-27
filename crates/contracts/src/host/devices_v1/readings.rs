use chrono::{DateTime, Utc};

use super::{BindingKey, Capability, DeviceError, Provider, Target};
use crate::observations::measurements_v1::{
    MeasurementWriter, Observation, ObservationId, ProducerGrant, Reading, Unit, WriteOutcome,
};

/// Explicit state, never a toggle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchState {
    On,
    Off,
}

/// An unavailable switch is not off. A meter outage is `Reading::Unavailable`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Evidence {
    Measurement { unit: Unit, reading: Reading },
    Switch(Option<SwitchState>),
}

impl Evidence {
    fn available(self) -> bool {
        match self {
            Self::Switch(state) => state.is_some(),
            Self::Measurement { reading, .. } => matches!(reading, Reading::Available { .. }),
        }
    }
}

/// Current evidence at the time of a read, not a lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    Fresh,
    Stale,
    Unavailable,
}

/// One normalized provider input. Observation identity survives a retransmit;
/// reconnect or read time must not extend the original freshness deadline.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    target: Target,
    id: ObservationId,
    observed_at: DateTime<Utc>,
    fresh_until: DateTime<Utc>,
    evidence: Evidence,
}

impl Sample {
    /// Check the normalized unit, value and target before updating live state.
    ///
    /// # Errors
    /// Rejects mismatched capabilities, invalid humidity, or a reversed deadline.
    pub fn new(
        target: Target,
        id: ObservationId,
        observed_at: DateTime<Utc>,
        fresh_until: DateTime<Utc>,
        evidence: Evidence,
    ) -> Result<Self, DeviceError> {
        let capability = target.endpoint.channel.capability;
        let valid = match evidence {
            Evidence::Switch(_) => capability == Capability::Switch,
            Evidence::Measurement { unit, reading } => {
                capability
                    .measurement()
                    .is_some_and(|kind| kind.unit() == unit)
                    && valid_range(unit, reading)
            }
        };
        if !valid || fresh_until < observed_at {
            return Err(DeviceError::InvalidReading);
        }
        Ok(Self {
            target,
            id,
            observed_at,
            fresh_until,
            evidence,
        })
    }

    /// Exact source, configuration revision and channel that produced the input.
    #[must_use]
    pub fn target(self) -> Target {
        self.target
    }

    /// Stable observation identity within this channel.
    #[must_use]
    pub fn id(self) -> ObservationId {
        self.id
    }

    /// Original observation time, not the time the consumer read it.
    #[must_use]
    pub fn observed_at(self) -> DateTime<Utc> {
        self.observed_at
    }

    /// Normalized reading or explicit outage.
    #[must_use]
    pub fn evidence(self) -> Evidence {
        self.evidence
    }

    /// Apply the provider deadline. A consumer may require a shorter window.
    #[must_use]
    pub fn freshness(self, now: DateTime<Utc>) -> Freshness {
        if !self.evidence.available() {
            Freshness::Unavailable
        } else if self.observed_at <= now && now < self.fresh_until {
            Freshness::Fresh
        } else {
            Freshness::Stale
        }
    }
}

fn valid_range(unit: Unit, reading: Reading) -> bool {
    let Reading::Available { value, target, .. } = reading else {
        return true;
    };
    match unit {
        Unit::Percent => {
            (0.0..=100.0).contains(&value.get())
                && target.is_none_or(|value| (0.0..=100.0).contains(&value.get()))
        }
        Unit::Celsius | Unit::Watts | Unit::KilowattHours => true,
    }
}

/// A single live slot, not history. Retain the outage across reconnects;
/// replace the slot on configuration or generation change.
pub struct Current {
    target: Target,
    latest: Option<Sample>,
}

impl Current {
    /// Start without a reading, even if the previous version had one.
    #[must_use]
    pub fn new(target: Target) -> Self {
        Self {
            target,
            latest: None,
        }
    }

    /// A retry is harmless. Outage wins a timestamp tie so unordered evidence
    /// cannot resurrect a disconnected device. History is independent of this slot.
    ///
    /// # Errors
    /// Refuses a foreign target, changed retry, time regression or ambiguous tie.
    pub fn update(&mut self, sample: Sample) -> Result<(), DeviceError> {
        if self.target != sample.target {
            return Err(DeviceError::SourceChanged);
        }
        if let Some(last) = self.latest
            && last != sample
        {
            if last.id == sample.id {
                return Err(DeviceError::InvalidReading);
            }
            if last.observed_at > sample.observed_at
                || (last.observed_at == sample.observed_at && sample.evidence.available())
            {
                return Err(DeviceError::NotFresh);
            }
        }
        self.latest = Some(sample);
        Ok(())
    }

    /// No known observation is distinct from an observed outage.
    #[must_use]
    pub fn latest(&self) -> Option<Sample> {
        self.latest
    }
}

/// Current evidence for one authorized domain binding.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoundReading {
    pub binding: BindingKey,
    pub sample: Sample,
    pub freshness: Freshness,
}

/// Submit once per channel, never per bound resource. The trusted publisher
/// retains this operation to completion once a commit can outlive cancellation.
/// The Observations writer independently fences the active generation.
///
/// # Errors
/// Rejects switches, retired or changed targets, and writer refusals.
pub async fn publish(
    provider: &dyn Provider,
    sample: Sample,
    writer: &dyn MeasurementWriter,
    grant: &ProducerGrant,
) -> Result<WriteOutcome, DeviceError> {
    let Evidence::Measurement { reading, .. } = sample.evidence else {
        return Err(DeviceError::Unsupported);
    };
    let endpoint = sample.target.endpoint;
    let source = provider.hold(endpoint).await?;
    source.catalog().verify(sample.target)?;
    let _configuration = source.into_publication();
    let observation = Observation {
        series: endpoint.series().ok_or(DeviceError::Unsupported)?,
        id: sample.id,
        observed_at: sample.observed_at,
        reading,
    };
    Ok(writer.submit(grant, observation).await?)
}
