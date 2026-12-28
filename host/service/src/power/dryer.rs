//! One ordered stream of paired publications per connection. Polling can
//! continue during a write; a recovery can never pass a refused outage.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};

use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingError, SensorBindingGrant, SensorBindingSnapshot, SensorBindings,
    },
    host::devices_v1::{DeviceError, Provider},
    observations::{
        dryer_inputs_v1::{
            DryerInput, DryerInputProducer, DryerInputScope, DryerInputWriteAccess,
            DryerInputWriter, DryerWriteError, bind_dryer_writer,
        },
        measurements_v1::PlaceId,
    },
};

use super::{
    Batch, PowerRefresh, Source,
    projection::Projection,
    publication::{Completion, Writes},
};

/// Reason the paired publisher could not establish or deliver evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DryerError {
    #[error(transparent)]
    Bindings(#[from] SensorBindingError),
    #[error(transparent)]
    Source(#[from] DeviceError),
    #[error(transparent)]
    Writer(#[from] DryerWriteError),
    #[error("dryer publication backlog exhausted")]
    Full,
    #[error("an outage occurred outside a paired refresh")]
    UnscopedOutage,
}

/// A refusal retries on the next poll. A gap stops the publisher until
/// the release reconciles coverage; live state and graphs remain independent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DryerStatus {
    Idle,
    Pending,
    Refused(DryerError),
    Gap(DryerError),
}

impl PowerRefresh {
    /// Register one paired writer on the existing refresh, independently
    /// of graph capture. Never replace unresolved work on re-registration.
    ///
    /// # Errors
    /// Refuses a second publisher on the same refresh owner.
    pub fn capture_dryers<W: DryerInputWriter + 'static>(
        &mut self,
        grant: Arc<SensorBindingGrant>,
        bindings: Arc<dyn SensorBindings>,
        writer: impl FnOnce(DryerInputWriteAccess) -> W,
    ) -> Result<(), DeviceError> {
        if self.dryers.is_some() {
            return Err(DeviceError::Ambiguous);
        }
        let (producer, access) = bind_dryer_writer(&grant);
        self.dryers = Some(Dryers {
            publisher: Arc::new(Publisher {
                grant,
                bindings,
                producer,
                writer: Box::new(writer(access)),
            }),
            backlog: VecDeque::new(),
            last: HashMap::new(),
            status: DryerStatus::Idle,
        });
        Ok(())
    }

    /// Check after shutdown, including for failures before any input was captured.
    #[must_use]
    pub fn dryer_status(&self) -> Option<DryerStatus> {
        self.dryers.as_ref().map(|d| d.status)
    }

    /// Inspect unpublished evidence in delivery order after shutdown.
    pub fn unresolved_dryers(&self) -> impl Iterator<Item = DryerInput> + '_ {
        self.dryers
            .iter()
            .flat_map(|d| &d.backlog)
            .flat_map(|batch| &batch.pairs)
            .map(|pair| pair.input)
    }
}

struct Publisher {
    grant: Arc<SensorBindingGrant>,
    bindings: Arc<dyn SensorBindings>,
    producer: DryerInputProducer,
    writer: Box<dyn DryerInputWriter>,
}

struct Queued {
    before: Arc<SensorBindingSnapshot>,
    pairs: VecDeque<Projection>,
}

impl Batch {
    fn verify_coverage(
        &self,
        scope: DryerInputScope,
        previous: Option<&Projection>,
    ) -> Result<(), DryerError> {
        if self.outages_lost
            || self.prior_outages.iter().any(|outage| {
                outage.target().endpoint.series() == Some(scope.binding().power().series)
                    && scope.contains(outage.observed_at())
                    && previous.is_none_or(|p| p.input.id() != uuid::Uuid::from(outage.id()).into())
            })
        {
            return Err(DryerError::UnscopedOutage);
        }
        Ok(())
    }
}

pub(super) struct Dryers {
    publisher: Arc<Publisher>,
    backlog: VecDeque<Queued>,
    last: HashMap<PlaceId, Projection>,
    status: DryerStatus,
}

impl Dryers {
    pub(super) async fn before(&mut self) -> Option<SensorBindingSnapshot> {
        if matches!(self.status, DryerStatus::Gap(_)) {
            return None;
        }
        match self.publisher.bindings.current(&self.publisher.grant).await {
            Ok(before) => Some(before),
            Err(error) => {
                self.status = DryerStatus::Gap(error.into());
                None
            }
        }
    }

    pub(super) fn record(
        &mut self,
        before: SensorBindingSnapshot,
        poll: Result<Option<&Batch>, DeviceError>,
    ) {
        if let Err(error) = self.enqueue(before, poll) {
            self.status = DryerStatus::Gap(error);
        }
    }

    fn enqueue(
        &mut self,
        before: SensorBindingSnapshot,
        poll: Result<Option<&Batch>, DeviceError>,
    ) -> Result<(), DryerError> {
        // Bound memory to 64 polls, including the in-flight head. Unlike
        // graph history we must never coalesce away a detector transition.
        const LIMIT: usize = 64;
        if before.dryers().is_empty() {
            self.last.clear();
            return Ok(());
        }
        let batch = poll?.ok_or(DeviceError::SourceChanged)?;
        let mut pairs = VecDeque::new();
        let mut last = HashMap::new();
        for &scope in before.dryers() {
            let place = scope.binding().place();
            let previous = self.last.get(&place).filter(|p| p.scope == scope);
            batch.verify_coverage(scope, previous)?;
            let Some(pair) = Projection::capture(&batch.samples, batch.captured_at, scope)? else {
                // A failed probe without a trustworthy outage has lost
                // coverage. A successful energy-only poll has not.
                batch.status?;
                last.extend(previous.map(|p| (place, *p)));
                continue;
            };
            if let Some(original) = previous.filter(|p| p.input.id() == pair.input.id()) {
                original.verify_repeat(pair)?;
                last.insert(place, *original);
            } else {
                pairs.push_back(pair);
                last.insert(place, pair);
            }
        }
        self.last = last;
        if !pairs.is_empty() {
            if self.backlog.len() >= LIMIT {
                return Err(DryerError::Full);
            }
            self.backlog.push_back(Queued {
                before: Arc::new(before),
                pairs,
            });
        }
        Ok(())
    }

    pub(super) fn dispatch(&mut self, source: &Source, tasks: &mut Writes) {
        if matches!(self.status, DryerStatus::Pending | DryerStatus::Gap(_)) {
            return;
        }
        let Some(head) = self.backlog.front() else {
            return;
        };
        let pair = *head
            .pairs
            .front()
            .expect("only nonempty batches are queued");
        let before = head.before.clone();
        let publisher = self.publisher.clone();
        let source = source.clone();
        let retry = matches!(self.status, DryerStatus::Refused(_));
        tasks.spawn(async move {
            Completion::Dryer(
                publisher
                    .submit(source.provider(), &before, pair, retry)
                    .await,
            )
        });
        self.status = DryerStatus::Pending;
    }

    pub(super) fn finish(&mut self, result: Result<(), DryerError>) {
        if result.is_ok() {
            let head = self
                .backlog
                .front_mut()
                .expect("the active batch stays queued");
            head.pairs.pop_front();
            if head.pairs.is_empty() {
                self.backlog.pop_front();
            }
        }
        // A coverage gap discovered by a concurrent poll is permanent,
        // even if an earlier input has just committed successfully.
        if !matches!(self.status, DryerStatus::Gap(_)) {
            self.status = match result {
                Ok(()) => DryerStatus::Idle,
                Err(
                    error @ (DryerError::Source(DeviceError::Unavailable)
                    | DryerError::Bindings(SensorBindingError::Unavailable)
                    | DryerError::Writer(DryerWriteError::Unavailable)),
                ) => DryerStatus::Refused(error),
                Err(error) => DryerStatus::Gap(error),
            };
        }
    }

    pub(super) fn interrupted(&mut self) {
        if self.status == DryerStatus::Pending {
            self.finish(Err(DryerWriteError::Unavailable.into()));
        }
    }
}

impl Publisher {
    async fn submit(
        &self,
        provider: &dyn Provider,
        before: &SensorBindingSnapshot,
        pair: Projection,
        retry: bool,
    ) -> Result<(), DryerError> {
        let source = provider.hold(pair.power().endpoint).await?;
        pair.verify(&*source)?;
        let _reservation = source.into_publication();
        let hold = self.bindings.hold_unchanged(&self.grant, before).await?;
        if !retry && !hold.unchanged().dryers().contains(&pair.scope) {
            // A closed interval cannot donate evidence to a replacement.
            // On retry an earlier attempt may already have committed:
            // require issue() to prove the original scope or report a gap.
            return Ok(());
        }
        let grant = self.producer.issue(&hold, pair.scope)?;
        self.writer.submit(&grant, &hold, pair.input).await?;
        Ok(())
    }
}
