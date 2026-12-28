//! One ordered stream of dryer publications per connection. Polling can
//! continue during a write; a recovery can never pass a refused outage.

mod temperature;

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};

use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingError, SensorBindingGrant, SensorBindingSnapshot, SensorBindings,
    },
    host::devices_v1::{DeviceError, Provider, Sample},
    observations::{
        dryer_inputs_v1::{
            DryerInput, DryerInputProducer, DryerInputWriteAccess, DryerInputWriter,
            DryerWriteError, bind_dryer_writer,
        },
        measurements_v1::PlaceId,
    },
};

use super::{
    Batch, PowerRefresh, Source,
    projection::Projection,
    publication::{Completion, Writes},
};

pub use temperature::AssistedTemperature;
use temperature::Temperatures;

/// Reason the dryer publisher could not establish or deliver evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DryerError {
    #[error(transparent)]
    Bindings(#[from] SensorBindingError),
    #[error(transparent)]
    Source(#[from] DeviceError),
    #[error(transparent)]
    Writer(#[from] DryerWriteError),
    #[error("assisted temperature: {0}")]
    Temperature(#[source] SensorBindingError),
    #[error("dryer publication backlog exhausted")]
    Full,
    #[error("an outage occurred outside a paired refresh")]
    UnscopedOutage,
}

/// A refusal retries on the next poll. A gap stops paired publication
/// until reconciliation. Independent temperature writes may still settle.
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
        self.dryers = Some(Box::new(Dryers {
            publisher: Arc::new(Publisher {
                grant,
                bindings,
                producer,
                writer: Box::new(writer(access)),
            }),
            temperature: None,
            pair_gap: None,
            blocked_pairs: Vec::new(),
            backlog: VecDeque::new(),
            last: HashMap::new(),
            status: DryerStatus::Idle,
        }));
        Ok(())
    }

    /// Check after shutdown, including for failures before any input was captured.
    #[must_use]
    pub fn dryer_status(&self) -> Option<DryerStatus> {
        self.dryers
            .as_ref()
            .map(|d| d.pair_gap.map_or(d.status, DryerStatus::Gap))
    }

    /// Inspect unpublished evidence in delivery order after shutdown.
    pub fn unresolved_dryers(&self) -> impl Iterator<Item = DryerInput> + '_ {
        self.dryers.iter().flat_map(|d| {
            d.blocked_pairs.iter().copied().chain(
                d.backlog
                    .iter()
                    .flat_map(|batch| &batch.pairs)
                    .map(|pair| pair.input),
            )
        })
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
    temperatures: VecDeque<Sample>,
    pairs: VecDeque<Projection>,
}

pub(super) struct Dryers {
    publisher: Arc<Publisher>,
    temperature: Option<Temperatures>,
    pair_gap: Option<DryerError>,
    blocked_pairs: Vec<DryerInput>,
    backlog: VecDeque<Queued>,
    last: HashMap<PlaceId, Projection>,
    status: DryerStatus,
}

impl Dryers {
    fn gap(&mut self, error: DryerError) {
        // A previous receipt can also fail while a poll is in progress.
        if matches!(self.status, DryerStatus::Gap(_)) {
            return;
        }
        self.status = DryerStatus::Gap(error);
        if self.pair_gap.is_none()
            && let Some(temperature) = &self.temperature
        {
            temperature.callback.gap(error);
        }
    }

    fn stop_pairs(&mut self, error: DryerError) {
        let Some(temperature) = &self.temperature else {
            return self.gap(error);
        };
        if self.pair_gap.is_none() {
            self.pair_gap = Some(error);
            temperature.callback.gap(error);
        }
    }

    // Do not move an in-flight head until its receipt has been accounted
    // for. Once stopped there can be no new pairs, only temperature work.
    fn set_aside_pairs(&mut self) {
        self.backlog.retain_mut(|batch| {
            self.blocked_pairs
                .extend(batch.pairs.drain(..).map(|p| p.input));
            !batch.temperatures.is_empty()
        });
    }

    pub(super) async fn before(&mut self) -> Option<SensorBindingSnapshot> {
        if matches!(self.status, DryerStatus::Gap(_)) {
            return None;
        }
        match self.publisher.bindings.current(&self.publisher.grant).await {
            Ok(before) => Some(before),
            Err(error) => {
                self.gap(error.into());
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
            self.gap(error);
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
        let temperatures = match &mut self.temperature {
            Some(temperature) => temperature.capture(&before, poll)?,
            None => VecDeque::new(),
        };
        let pairs = self.pairs(&before, poll).unwrap_or_else(|error| {
            self.stop_pairs(error);
            VecDeque::new()
        });
        if temperatures.is_empty() && pairs.is_empty() {
            return Ok(());
        }
        if self.backlog.len() >= LIMIT {
            return Err(DryerError::Full);
        }
        self.backlog.push_back(Queued {
            before: Arc::new(before),
            temperatures,
            pairs,
        });
        Ok(())
    }

    fn pairs(
        &mut self,
        before: &SensorBindingSnapshot,
        poll: Result<Option<&Batch>, DeviceError>,
    ) -> Result<VecDeque<Projection>, DryerError> {
        if self.pair_gap.is_some() || before.dryers().is_empty() {
            self.last.clear();
            return Ok(VecDeque::new());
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
        Ok(pairs)
    }

    pub(super) fn dispatch(&mut self, source: &Source, tasks: &mut Writes) {
        if matches!(self.status, DryerStatus::Pending | DryerStatus::Gap(_)) {
            return;
        }
        if self.pair_gap.is_some() {
            self.set_aside_pairs();
        }
        let Some(head) = self.backlog.front() else {
            return;
        };
        let before = head.before.clone();
        let publisher = self.publisher.clone();
        let source = source.clone();
        // Each receipt advances exactly one item. Never acquire a pair's
        // inventory fence while its temperature transaction is outstanding.
        if let Some(&sample) = head.temperatures.front() {
            let callback = self
                .temperature
                .as_ref()
                .expect("queued temperatures retain their registration")
                .callback
                .clone();
            tasks.spawn(async move {
                Completion::Dryer(
                    temperature::submit(
                        &*callback,
                        source.provider(),
                        &publisher.grant,
                        &before,
                        sample,
                    )
                    .await,
                )
            });
        } else {
            let pair = *head
                .pairs
                .front()
                .expect("only nonempty batches are queued");
            let retry = matches!(self.status, DryerStatus::Refused(_));
            tasks.spawn(async move {
                Completion::Dryer(
                    publisher
                        .submit(source.provider(), &before, pair, retry)
                        .await,
                )
            });
        }
        self.status = DryerStatus::Pending;
    }

    pub(super) fn finish(&mut self, result: Result<(), DryerError>) {
        if result.is_ok() {
            let head = self
                .backlog
                .front_mut()
                .expect("the active batch stays queued");
            if head.temperatures.pop_front().is_none() {
                head.pairs.pop_front();
            }
            if head.temperatures.is_empty() && head.pairs.is_empty() {
                self.backlog.pop_front();
            }
        }
        // A coverage gap discovered by a concurrent poll is permanent,
        // even if an earlier input has just committed successfully.
        if !matches!(self.status, DryerStatus::Gap(_)) {
            match result {
                Ok(()) => self.status = DryerStatus::Idle,
                Err(
                    error @ (DryerError::Source(DeviceError::Unavailable)
                    | DryerError::Bindings(SensorBindingError::Unavailable)
                    | DryerError::Temperature(SensorBindingError::Unavailable)
                    | DryerError::Writer(DryerWriteError::Unavailable)),
                ) => self.status = DryerStatus::Refused(error),
                Err(error)
                    if self
                        .backlog
                        .front()
                        .is_some_and(|b| b.temperatures.is_empty()) =>
                {
                    self.status = DryerStatus::Idle;
                    self.stop_pairs(error);
                }
                Err(error) => self.gap(error),
            }
        }
    }

    pub(super) fn ready(&self) -> bool {
        self.status == DryerStatus::Idle
    }

    pub(super) fn interrupted(&mut self) {
        if self.status == DryerStatus::Pending {
            let head = self.backlog.front().expect("a pending batch stays queued");
            let error = if head.temperatures.is_empty() {
                DryerWriteError::Unavailable.into()
            } else {
                DryerError::Temperature(SensorBindingError::Unavailable)
            };
            self.finish(Err(error));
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
