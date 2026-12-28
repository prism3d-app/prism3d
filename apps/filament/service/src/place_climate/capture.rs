//! Admission for the lossless detector stream, independent of graph capture.
//! The release supplies the installation's policy and interruption history.

use std::sync::Arc;

use prism3d_contracts::{
    filament::sensor_bindings_v1::SensorSource,
    observations::{
        capture_v1::{Eligibility, Required, Sampling},
        dryer_inputs_v1::{DryerInputScope, DryerReplayError},
    },
};

/// The effective detector settings for this exact assignment and enablement
/// interval. The guard excludes policy changes until the owner settles.
pub struct DetectorWindow {
    pub power: Sampling,
    pub energy: Option<Sampling>,
    /// Includes off/on transitions during silence and prior publisher gaps.
    pub interrupted: bool,
    pub guard: Box<dyn Send + Sync>,
}

/// Trusted release port. Both callbacks run under owner locks: never wait
/// for another database or a Settings operation here. If continuity cannot
/// be proven (including after restart), report an interrupted window.
#[derive(Clone)]
pub struct DetectorCapture {
    window: Arc<dyn Fn(DryerInputScope) -> DetectorWindow + Send + Sync>,
    interrupt: Arc<dyn Fn(SensorSource) + Send + Sync>,
}

impl DetectorCapture {
    /// The interrupt callback must invalidate the generation's active
    /// detector windows before returning, even if no further polls arrive.
    pub fn new(
        window: impl Fn(DryerInputScope) -> DetectorWindow + Send + Sync + 'static,
        interrupt: impl Fn(SensorSource) + Send + Sync + 'static,
    ) -> Self {
        Self {
            window: Arc::new(window),
            interrupt: Arc::new(interrupt),
        }
    }

    pub(super) fn interrupt(&self, source: SensorSource) {
        (self.interrupt)(source);
    }

    pub(crate) fn hold(
        &self,
        scope: DryerInputScope,
    ) -> Result<Box<dyn Send + Sync>, DryerReplayError> {
        let window = (self.window)(scope);
        let full = |mode| Required::EveryReading.check(mode) == Eligibility::Sufficient;
        if window.interrupted
            || !full(window.power)
            || (scope.binding().energy().is_some() && !window.energy.is_some_and(full))
        {
            return Err(DryerReplayError::Gap);
        }
        Ok(window.guard)
    }
}
