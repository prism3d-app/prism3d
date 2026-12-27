//! The sealed record keeps one incident, not a fresh observation on every
//! blocked poll. Only its exact outages may pass the publication fence.

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::{
        Catalog, DeviceError, Endpoint, Operation, Provider, Sample, SourceHold, publish,
    },
    observations::measurements_v1::{MeasurementWriter, ProducerGrant, WriteOutcome},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{HomeKit, Poll, State};

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) struct Quarantine {
    ambiguous: bool,
    at: DateTime<Utc>,
    incident: Uuid,
}

impl Quarantine {
    pub(super) fn new(error: DeviceError, at: DateTime<Utc>) -> Self {
        Self {
            ambiguous: error == DeviceError::Ambiguous,
            at,
            incident: Uuid::new_v4(),
        }
    }

    fn error(self) -> DeviceError {
        if self.ambiguous {
            DeviceError::Ambiguous
        } else {
            DeviceError::SourceChanged
        }
    }

    pub(super) fn report(self, state: &State) -> Result<Poll, DeviceError> {
        let mut samples = Vec::new();
        // Observation IDs are scoped to a series. Keep the same ID and
        // instant on retry, including after restoring the sealed decision.
        if let Some(registry) = &state.pairing.registry {
            for &sensor in registry.keys() {
                samples.push(Sample::new(
                    state.registration.target(sensor),
                    self.incident.into(),
                    self.at,
                    self.at,
                    sensor.evidence(None),
                )?);
            }
        }
        Ok(Poll {
            status: Err(self.error()),
            samples,
        })
    }

    pub(super) fn check(
        self,
        state: &State,
        publishing: Option<Sample>,
    ) -> Result<(), DeviceError> {
        let sample = publishing.ok_or(self.error())?;
        if !self.report(state)?.samples.contains(&sample) {
            return Err(self.error());
        }
        Ok(())
    }
}

impl HomeKit {
    /// Submit a poll result under the live source fence. Retain the operation
    /// through commit. On quarantine only the recorded outage can be submitted.
    ///
    /// # Errors
    /// Rejects foreign or retired samples and propagates writer refusals.
    pub async fn publish(
        &self,
        sample: Sample,
        writer: &dyn MeasurementWriter,
        grant: &ProducerGrant,
    ) -> Result<WriteOutcome, DeviceError> {
        publish(&Publication(self, sample), sample, writer, grant).await
    }
}

// Never expose the publication exception through a domain's Devices port.
struct Publication<'a>(&'a HomeKit, Sample);

impl Provider for Publication<'_> {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { Err(DeviceError::Unsupported) })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        self.0.reserve(endpoint, Some(self.1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::homekit::tests::{Device, temperature};

    #[tokio::test]
    async fn publication_cannot_probe_the_accessory_or_discover_bindable_targets() {
        let device = Device::new(vec![temperature()]).await;
        let sample = device.poll(20).await.samples[0];
        let restricted = Publication(&device.adapter, sample);
        assert_eq!(restricted.discover().await, Err(DeviceError::Unsupported));
        // Discovery through the live provider remains a separate fresh poll.
        assert_eq!(device.discover().await, Err(DeviceError::NotFresh));
    }
}
