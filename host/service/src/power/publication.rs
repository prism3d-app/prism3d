//! Polling owns the live clock. Each selected series has one ordered writer;
//! only its own backlog waits for that writer.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};

use prism3d_contracts::{
    host::devices_v1::{DeviceError, Endpoint, Evidence, Sample, publish},
    observations::measurements_v1::{
        MeasurementWriter, ProducerGrant, Reading, WriteError, WriteOutcome,
    },
};
use tokio::{
    sync::watch,
    task::{JoinError, JoinSet},
    time::{Instant, sleep_until},
};

use super::{Connection, DryerError, PowerRefresh, Refresh, Source};

type Receipt = Result<WriteOutcome, DeviceError>;
pub(super) type Writes = JoinSet<Completion>;

pub(super) enum Completion {
    Measurement(Endpoint, Receipt),
    Dryer(Result<(), DryerError>),
}

struct Producer {
    writer: Box<dyn MeasurementWriter>,
    grant: ProducerGrant,
}

#[derive(Clone, Copy)]
enum Delivery {
    Idle,
    Active,
    Blocked(DeviceError),
}

pub(super) struct Destination {
    producer: Arc<Producer>,
    accepted: Option<Sample>,
    delivery: Delivery,
    backlog: VecDeque<Sample>,
}

impl Destination {
    pub(super) fn new(grant: ProducerGrant, writer: impl MeasurementWriter + 'static) -> Self {
        Self {
            producer: Arc::new(Producer {
                writer: Box::new(writer),
                grant,
            }),
            accepted: None,
            delivery: Delivery::Idle,
            backlog: VecDeque::new(),
        }
    }

    pub(super) fn unresolved(&self) -> impl Iterator<Item = Sample> + '_ {
        self.backlog.iter().copied()
    }

    fn record(&mut self, sample: Sample) {
        // Bound retained observations even during prolonged storage failure.
        // Keep the dispatched head and the first intervening outage. Never
        // report uninterrupted availability by keeping just a later recovery.
        const LIMIT: usize = 64;
        if self.accepted == Some(sample) || self.backlog.back() == Some(&sample) {
            return;
        }
        if self.backlog.len() == LIMIT {
            let outage = self
                .backlog
                .iter()
                .skip(1)
                .find(|input| {
                    matches!(
                        input.evidence(),
                        Evidence::Measurement {
                            reading: Reading::Unavailable,
                            ..
                        }
                    )
                })
                .copied();
            self.backlog.truncate(1);
            self.backlog.extend(outage);
            tracing::warn!("power history backlog full; coalesced delayed samples");
        }
        self.backlog.push_back(sample);
    }

    fn dispatch(&mut self, source: &Source, tasks: &mut Writes) {
        let Some(&sample) = self.backlog.front() else {
            return;
        };
        if !matches!(self.delivery, Delivery::Idle) {
            return;
        }
        let producer = self.producer.clone();
        let source = source.clone();
        tasks.spawn(async move {
            // A retry re-enters the normal source and generation checks with
            // the original target, timestamp, evidence and observation ID.
            let result = publish(
                source.provider(),
                sample,
                &*producer.writer,
                &producer.grant,
            )
            .await;
            Completion::Measurement(sample.target().endpoint, result)
        });
        self.delivery = Delivery::Active;
    }

    fn finish(&mut self, result: Receipt) {
        self.delivery = match result {
            Ok(_) => {
                self.accepted = self.backlog.pop_front();
                Delivery::Idle
            }
            // Retry a transient refusal on the next poll, not in a tight loop.
            Err(DeviceError::Unavailable | DeviceError::Submission(WriteError::Unavailable)) => {
                Delivery::Idle
            }
            // A credential change can retire the target without retiring
            // the series. Never let a recovery overtake the refused outage.
            Err(error) => Delivery::Blocked(error),
        };
    }

    fn report(&self, endpoint: Endpoint, report: &mut Refresh) {
        match self.delivery {
            Delivery::Active => {
                report.pending.insert(endpoint);
            }
            Delivery::Blocked(error) => {
                report.pending.remove(&endpoint);
                report.writes.insert(endpoint, Err(error));
            }
            Delivery::Idle => {
                report.pending.remove(&endpoint);
            }
        }
    }
}

impl PowerRefresh {
    async fn poll(&mut self, tasks: &mut Writes) -> Result<Refresh, JoinError> {
        let before = match &mut self.dryers {
            Some(dryers) => dryers.before().await,
            None => None,
        };
        let poll = self.source.provider().poll_power().await;
        // An earlier write may have completed while the provider was answering.
        // Settle it before deduplication and dispatch, retaining its receipt
        // in this report rather than overwriting it with the new poll.
        let writes = self.collect_ready(tasks).await?;
        if let (Some(dryers), Some(before)) = (&mut self.dryers, before) {
            dryers.record(
                before,
                poll.as_ref().map(Option::as_ref).map_err(|&error| error),
            );
            dryers.dispatch(&self.source, tasks);
        }
        let (status, samples) = match poll {
            Ok(Some(batch)) => (batch.status, batch.samples),
            Ok(None) => (Ok(Connection::Unconfigured), Vec::new()),
            Err(error) => (Err(error), Vec::new()),
        };
        let mut report = Refresh {
            status,
            dryers: self.dryer_status(),
            pending: Default::default(),
            writes,
        };
        for sample in samples {
            if let Some(channel) = self.selected.get_mut(&sample.target().endpoint) {
                channel.record(sample);
            }
        }
        for (&endpoint, channel) in &mut self.selected {
            channel.dispatch(&self.source, tasks);
            channel.report(endpoint, &mut report);
        }
        Ok(report)
    }

    async fn collect_ready(
        &mut self,
        tasks: &mut Writes,
    ) -> Result<HashMap<Endpoint, Receipt>, JoinError> {
        let mut writes = HashMap::new();
        while let Some(result) = tasks.try_join_next() {
            if let Completion::Measurement(endpoint, receipt) = self.settle(result, tasks).await? {
                writes.insert(endpoint, receipt);
            }
        }
        Ok(writes)
    }

    async fn settle(
        &mut self,
        result: Result<Completion, JoinError>,
        tasks: &mut Writes,
    ) -> Result<Completion, JoinError> {
        // An interrupted task is not a writer refusal. Stop scheduling, but
        // do not let dropping the JoinSet abort other outstanding commits.
        if result.is_err() {
            while tasks.join_next().await.is_some() {}
        }
        let completed = result?;
        match completed {
            Completion::Measurement(endpoint, receipt) => self
                .selected
                .get_mut(&endpoint)
                .expect("selection is fixed while running")
                .finish(receipt),
            Completion::Dryer(receipt) => self
                .dryers
                .as_mut()
                .expect("dryer registration is fixed while running")
                .finish(receipt),
        }
        Ok(completed)
    }

    async fn complete(
        &mut self,
        result: Result<Completion, JoinError>,
        tasks: &mut Writes,
        reports: &watch::Sender<Option<Refresh>>,
    ) -> Result<(), JoinError> {
        let (endpoint, receipt) = match self.settle(result, tasks).await? {
            Completion::Measurement(endpoint, receipt) => (endpoint, receipt),
            Completion::Dryer(receipt) => {
                if receipt.is_ok()
                    && let Some(dryers) = &mut self.dryers
                {
                    dryers.dispatch(&self.source, tasks);
                }
                reports.send_modify(|value| {
                    let report = value.as_mut().expect("a poll precedes every publication");
                    report.dryers = self.dryer_status();
                });
                return Ok(());
            }
        };
        let channel = self
            .selected
            .get_mut(&endpoint)
            .expect("selection is fixed while running");
        if receipt.is_ok() {
            channel.dispatch(&self.source, tasks);
        }
        reports.send_modify(|value| {
            let report = value.as_mut().expect("a poll precedes every publication");
            report.writes.insert(endpoint, receipt);
            channel.report(endpoint, report);
        });
        Ok(())
    }

    pub(super) async fn run(
        mut self,
        mut changes: watch::Receiver<()>,
        reports: watch::Sender<Option<Refresh>>,
    ) -> Result<Self, JoinError> {
        let mut tasks = Writes::new();
        let mut next = Instant::now();
        while changes.has_changed().is_ok() {
            tokio::select! {
                Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                    self.complete(result, &mut tasks, &reports).await?;
                    continue;
                }
                change = changes.changed() => if change.is_err() { break },
                () = sleep_until(next) => (),
            }
            changes.borrow_and_update();
            next = Instant::now() + self.source.provider().cadence();
            reports.send_replace(Some(self.poll(&mut tasks).await?));
        }
        // Do not abort a possibly committing write or release its source
        // reservation just because the release is changing configuration.
        while let Some(result) = tasks.join_next().await {
            self.complete(result, &mut tasks, &reports).await?;
        }
        Ok(self)
    }
}
