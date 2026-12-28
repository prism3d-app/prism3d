//! The release owns the timer writer and its retirement. Host owns the
//! original sample and assignment snapshot until the writer acknowledges it.

use std::{
    collections::{HashMap, VecDeque},
    pin::Pin,
    sync::Arc,
};

use prism3d_contracts::{
    filament::sensor_bindings_v1::{SensorBindingError, SensorBindingGrant, SensorBindingSnapshot},
    host::devices_v1::{DeviceError, Evidence, Provider, Sample, SourceHold},
    observations::measurements_v1::{Capability, Quality, Reading, Series},
};

use super::{Batch, DryerError, DryerStatus, PowerRefresh};
use crate::power::projection::unique;

/// Trusted release callbacks on the source's ordered dryer publisher.
pub trait AssistedTemperature: Send + Sync {
    /// Recheck the original assignments. Use `SourceHold::into_publication`
    /// before waiting on storage so only the configuration stays fenced.
    /// Return success only after settlement or a verified no-op.
    ///
    /// # Errors
    /// `Unavailable` retries the same sample. Other errors stop publication.
    fn record<'a>(
        &'a self,
        grant: &'a SensorBindingGrant,
        before: &'a SensorBindingSnapshot,
        sample: Sample,
        source: Box<dyn SourceHold>,
    ) -> Pin<Box<dyn Future<Output = Result<(), SensorBindingError>> + Send + 'a>>;

    /// Latch a permanent gap for reader review, including failures before
    /// any sample was captured. Runs once on the poll loop; never block.
    fn gap(&self, error: DryerError);
}

impl PowerRefresh {
    /// Add assisted temperature to a `capture_dryers` registration. A
    /// temperature assignment does not require an enabled power detector.
    ///
    /// # Errors
    /// Requires an idle publisher with no existing callback or backlog.
    pub fn capture_assisted_temperature(
        &mut self,
        callback: Arc<dyn AssistedTemperature>,
    ) -> Result<(), DeviceError> {
        let dryers = self.dryers.as_mut().ok_or(DeviceError::Unsupported)?;
        if dryers.temperature.is_some()
            || dryers.status != DryerStatus::Idle
            || !dryers.backlog.is_empty()
        {
            return Err(DeviceError::Ambiguous);
        }
        dryers.temperature = Some(Temperatures {
            callback,
            last: HashMap::new(),
        });
        Ok(())
    }

    /// Inspect unacknowledged temperature evidence in delivery order.
    pub fn unresolved_temperatures(&self) -> impl Iterator<Item = Sample> + '_ {
        self.dryers
            .iter()
            .flat_map(|d| &d.backlog)
            .flat_map(|batch| &batch.temperatures)
            .copied()
    }
}

pub(super) struct Temperatures {
    pub(super) callback: Arc<dyn AssistedTemperature>,
    last: HashMap<Series, Sample>,
}

impl Temperatures {
    pub(super) fn capture(
        &mut self,
        before: &SensorBindingSnapshot,
        poll: Result<Option<&Batch>, DeviceError>,
    ) -> Result<VecDeque<Sample>, DeviceError> {
        let mut samples = VecDeque::new();
        let mut last = HashMap::new();
        for scope in before.channels() {
            let series = scope.series;
            // The callback processes all matching places for this series.
            if series.capability != Capability::Temperature || last.contains_key(&series) {
                continue;
            }
            let batch = poll?.ok_or(DeviceError::SourceChanged)?;
            let Some(sample) = unique(&batch.samples, series)? else {
                continue;
            };
            if !scope.contains(sample.observed_at())
                || sample.observed_at() > batch.captured_at
                || !measured(sample)
            {
                continue;
            }
            last.insert(series, sample);
            if self.is_new(series, sample)? {
                samples.push_back(sample);
            }
        }
        self.last = last;
        Ok(samples)
    }

    fn is_new(&self, series: Series, sample: Sample) -> Result<bool, DeviceError> {
        match self.last.get(&series) {
            Some(previous) if *previous == sample => Ok(false),
            Some(previous) if previous.id() == sample.id() => Err(DeviceError::InvalidReading),
            _ => Ok(true),
        }
    }
}

fn measured(sample: Sample) -> bool {
    matches!(
        sample.evidence(),
        Evidence::Measurement {
            reading: Reading::Available {
                quality: Quality::Measured,
                ..
            },
            ..
        }
    )
}

pub(super) async fn submit(
    callback: &dyn AssistedTemperature,
    provider: &dyn Provider,
    grant: &SensorBindingGrant,
    before: &SensorBindingSnapshot,
    sample: Sample,
) -> Result<(), DryerError> {
    let target = sample.target();
    let source = provider.hold(target.endpoint).await?;
    if !source.catalog().targets().any(|current| current == target) {
        return Err(DeviceError::SourceChanged.into());
    }
    callback
        .record(grant, before, sample, source)
        .await
        .map_err(DryerError::Temperature)
}
