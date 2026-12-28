//! Release-owned publication. The existing Filament worker is the only
//! consumer; a live read, browser connection or wake is never a detector.

use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};

use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingError, SensorBindingGrant, SensorBindingSnapshot, SensorSource,
        bind_sensor_source,
    },
    host::devices_v1::{DeviceError, Sample, SourceHold},
    observations::{
        dryer_inputs_v1::{DryerInput, DryerInputWriteAccess, DryerInputWriter},
        measurements_v1::SourceId,
    },
};
use prism3d_host::power::{
    AssistedTemperature, DryerError, DryerStatus, PowerMonitor, PowerRefresh, ShutdownError,
};

use super::{DetectorCapture, PublisherBindings, Sources};

// Replacing a generation must not start a second poller for the same
// connection. Only a confirmed drain releases the registration, not Drop.
#[derive(Clone, Default)]
pub(crate) struct Publishers(Arc<Mutex<HashSet<SourceId>>>);

struct Publisher {
    source: SensorSource,
    capture: DetectorCapture,
    bindings: Arc<PublisherBindings>,
}

impl AssistedTemperature for Publisher {
    fn record<'a>(
        &'a self,
        grant: &'a SensorBindingGrant,
        before: &'a SensorBindingSnapshot,
        sample: Sample,
        source: Box<dyn SourceHold>,
    ) -> Pin<Box<dyn Future<Output = Result<(), SensorBindingError>> + Send + 'a>> {
        Box::pin(
            self.bindings
                .record_assisted_temperature(grant, before, sample, source),
        )
    }

    fn gap(&self, error: DryerError) {
        tracing::warn!(%error, "ordered dryer publication lost coverage");
        self.capture.interrupt(self.source);
    }
}

impl Sources {
    /// Start the sole polling owner for this activated source generation.
    /// Register any live place or Machines ports on `refresh` before transfer.
    /// The release retains exclusive custody until `retire` succeeds.
    ///
    /// # Errors
    /// Refuses a legacy installation or an already registered publisher.
    pub fn monitor<W: DryerInputWriter + 'static>(
        &self,
        mut refresh: PowerRefresh,
        source: SensorSource,
        writer: impl FnOnce(DryerInputWriteAccess) -> W,
    ) -> Result<PlaceMonitor, DeviceError> {
        let inputs = self.ordered_inputs().ok_or(DeviceError::Unavailable)?;
        let (grant, access) = bind_sensor_source(source);
        let bindings = Arc::new(PublisherBindings::new(
            inputs.inventory.clone(),
            access,
            inputs.capture.clone(),
        ));
        let publisher = Arc::new(Publisher {
            source,
            capture: inputs.capture.clone(),
            bindings: bindings.clone(),
        });
        refresh.capture_dryers(Arc::new(grant), bindings, writer)?;
        refresh.capture_assisted_temperature(publisher.clone())?;
        if !inputs
            .publishers
            .0
            .lock()
            .expect("dryer publishers")
            .insert(source.id)
        {
            return Err(DeviceError::Ambiguous);
        }
        Ok(PlaceMonitor {
            publishers: inputs.publishers.clone(),
            publisher,
            state: State::Running(refresh.start()),
        })
    }
}

/// Shutdown must finish under the original source registration. A dropped
/// waiter can resume the same drain without spawning or aborting any writes.
#[must_use]
pub struct PlaceMonitor {
    publishers: Publishers,
    publisher: Arc<Publisher>,
    state: State,
}

type Drain = Pin<Box<dyn Future<Output = Result<PowerRefresh, ShutdownError>> + Send>>;

enum State {
    Running(PowerMonitor),
    Draining(Drain),
    Stopped(Box<PowerRefresh>),
    Closing,
    Failed,
    Retired,
    Reconciled,
}

/// The stopped registration's evidence, not a successful delivery receipt.
/// The release must account for it under the original assignments.
#[must_use]
pub struct ReviewedGap {
    pub source: SensorSource,
    pub cause: DryerError,
    pub pairs: Vec<DryerInput>,
    pub temperatures: Vec<Sample>,
    pub history: Vec<Sample>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DrainError {
    #[error("monitor stopped without confirming a drain")]
    Monitor,
    #[error("pending observations require reconciliation under the same registration")]
    Unsettled,
    #[error("detector coverage needs review")]
    Gap,
}

impl PlaceMonitor {
    /// Wake or inspect the current loop. A stopped registration never polls.
    #[must_use]
    pub fn running(&self) -> Option<&PowerMonitor> {
        match &self.state {
            State::Running(monitor) => Some(monitor),
            _ => None,
        }
    }

    /// Inspect the exact pending inputs, including after a writer interruption.
    #[must_use]
    pub fn unresolved(&self) -> Option<&PowerRefresh> {
        match &self.state {
            State::Stopped(owner) => Some(owner),
            _ => None,
        }
    }

    /// Resume the same owner after a transient refusal or lost receipt.
    /// A permanent gap cannot be repaired by a fresh poll.
    pub fn retry(&mut self) -> bool {
        match std::mem::replace(&mut self.state, State::Failed) {
            State::Stopped(owner) if !matches!(owner.dryer_status(), Some(DryerStatus::Gap(_))) => {
                self.state = State::Running(owner.start());
                true
            }
            state => {
                self.state = state;
                false
            }
        }
    }

    /// Stop polling, settle all graph and paired writes, then close the
    /// independent temperature slot. Repeat after cancellation.
    ///
    /// # Errors
    /// Never retire a source whose evidence has not been accounted for.
    pub async fn retire(&mut self) -> Result<(), DrainError> {
        self.state = match std::mem::replace(&mut self.state, State::Failed) {
            State::Running(monitor) => State::Draining(Box::pin(monitor.shutdown())),
            state => state,
        };
        if let State::Draining(drain) = &mut self.state {
            self.state = match drain.await {
                Ok(owner) => State::Stopped(Box::new(owner)),
                Err(ShutdownError::Publication { owner, .. }) => State::Stopped(owner),
                Err(ShutdownError::Monitor(cause)) => {
                    tracing::warn!(%cause, "could not confirm the dryer monitor drain");
                    self.publisher.capture.interrupt(self.publisher.source);
                    State::Failed
                }
            };
        }
        match &self.state {
            State::Retired => return Ok(()),
            State::Reconciled => return Err(DrainError::Gap),
            State::Stopped(owner) => {
                settled(owner)?;
                self.state = State::Closing;
            }
            State::Closing => {}
            _ => return Err(DrainError::Monitor),
        }
        self.close().await?;
        self.state = State::Retired;
        Ok(())
    }

    /// After `retire` reports a gap, inspect `unresolved()` and reconcile
    /// under exclusive release custody. Only then transfer the remaining
    /// evidence and permit a new registration. Never resume the old stream.
    ///
    /// # Errors
    /// Requires a stopped owner and durable review or disablement of every
    /// affected detector. A cancelled call retains the owner and reservation.
    pub async fn retire_after_review(&mut self) -> Result<ReviewedGap, DrainError> {
        let owner = self.unresolved().ok_or(DrainError::Monitor)?;
        let Some(DryerStatus::Gap(cause)) = owner.dryer_status() else {
            return Err(DrainError::Unsettled);
        };
        let source = self.publisher.source;
        if self
            .publisher
            .bindings
            .awaiting_review(source)
            .await
            .map_err(|error| {
                tracing::warn!(%error, "cannot verify detector review");
                DrainError::Unsettled
            })?
        {
            return Err(DrainError::Gap);
        }
        let evidence = ReviewedGap {
            source,
            cause,
            pairs: owner.unresolved_dryers().collect(),
            temperatures: owner.unresolved_temperatures().collect(),
            history: owner.unresolved().collect(),
        };
        self.close().await?;
        self.state = State::Reconciled;
        Ok(evidence)
    }

    async fn close(&mut self) -> Result<(), DrainError> {
        if let Err(error) = self.publisher.bindings.retire_assisted_temperature().await {
            tracing::warn!(%error, "could not confirm the temperature write");
            self.publisher.capture.interrupt(self.publisher.source);
            self.state = State::Failed;
            return Err(DrainError::Monitor);
        }
        self.publishers
            .0
            .lock()
            .expect("dryer publishers")
            .remove(&self.publisher.source.id);
        Ok(())
    }
}

fn settled(owner: &PowerRefresh) -> Result<(), DrainError> {
    if matches!(owner.dryer_status(), Some(DryerStatus::Gap(_))) {
        return Err(DrainError::Gap);
    }
    if owner.dryer_status() != Some(DryerStatus::Idle)
        || owner.unresolved_dryers().next().is_some()
        || owner.unresolved_temperatures().next().is_some()
        || owner.unresolved().next().is_some()
    {
        return Err(DrainError::Unsettled);
    }
    Ok(())
}
