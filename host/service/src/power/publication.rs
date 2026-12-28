//! Polling owns the live clock. Each selected series has one ordered writer;
//! only its own backlog waits for that writer.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};

use prism3d_contracts::{
    host::devices_v1::{Capability, DeviceError, Endpoint, Evidence, Sample, publish},
    observations::measurements_v1::{
        MeasurementWriter, ProducerGrant, Reading, WriteError, WriteOutcome,
    },
};
use tokio::{
    sync::watch,
    task::{JoinError, JoinSet},
    time::{Instant, sleep_until},
};

use super::{Connection, DryerError, PowerRefresh, Refresh, ShutdownError, Source};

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
        let writes = self.collect_ready(tasks);
        if let (Some(dryers), Some(before)) = (&mut self.dryers, before) {
            dryers.record(
                before,
                poll.as_ref().map(Option::as_ref).map_err(|&error| error),
            );
        }
        if let (Some(observe), Ok(Some(batch))) = (&self.meters, &poll)
            && batch.status == Ok(Connection::Connected)
        {
            let meters = batch
                .samples
                .iter()
                .copied()
                .filter(|sample| sample.target().endpoint.channel.capability == Capability::Power)
                .collect::<Vec<_>>();
            if !meters.is_empty() {
                observe(meters).await;
            }
        }
        let status = self.record_graph(poll);
        // Keep this poll even if another writer failed during I/O, but
        // never start another submission after observing an interruption.
        let writes = writes?;
        if let Some(dryers) = &mut self.dryers {
            dryers.dispatch(&self.source, tasks);
        }
        let mut report = Refresh {
            status,
            outages_lost: self.outages_lost,
            dryers: self.dryer_status(),
            pending: Default::default(),
            writes,
        };
        for (&endpoint, channel) in &mut self.selected {
            channel.dispatch(&self.source, tasks);
            channel.report(endpoint, &mut report);
        }
        Ok(report)
    }

    fn record_graph(
        &mut self,
        poll: Result<Option<super::Batch>, DeviceError>,
    ) -> Result<Connection, DeviceError> {
        let Some(batch) = poll? else {
            return Ok(Connection::Unconfigured);
        };
        self.outages_lost |= batch.outages_lost;
        for sample in batch.prior_outages.into_iter().chain(batch.samples) {
            if let Some(channel) = self.selected.get_mut(&sample.target().endpoint) {
                channel.record(sample);
            }
        }
        batch.status
    }

    fn collect_ready(
        &mut self,
        tasks: &mut Writes,
    ) -> Result<HashMap<Endpoint, Receipt>, JoinError> {
        let mut writes = HashMap::new();
        while let Some(result) = tasks.try_join_next() {
            if let Completion::Measurement(endpoint, receipt) = self.settle(result?) {
                writes.insert(endpoint, receipt);
            }
        }
        Ok(writes)
    }

    fn settle(&mut self, completed: Completion) -> Completion {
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
        completed
    }

    fn complete(
        &mut self,
        result: Result<Completion, JoinError>,
        tasks: &mut Writes,
        reports: &watch::Sender<Option<Refresh>>,
    ) -> Result<(), JoinError> {
        let (endpoint, receipt) = match self.settle(result?) {
            Completion::Measurement(endpoint, receipt) => (endpoint, receipt),
            Completion::Dryer(_) => {
                if let Some(dryers) = &mut self.dryers
                    && dryers.ready()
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
        changes: watch::Receiver<()>,
        reports: watch::Sender<Option<Refresh>>,
    ) -> Result<Self, ShutdownError> {
        let mut tasks = Writes::new();
        if let Err(cause) = self.drive(changes, reports, &mut tasks).await {
            self.drain_interrupted(tasks).await;
            return Err(ShutdownError::Publication {
                cause,
                owner: Box::new(self),
            });
        }
        Ok(self)
    }

    async fn drain_interrupted(&mut self, mut tasks: Writes) {
        // Stop scheduling, but account for every definitive receipt.
        // Only interrupted heads remain active after the drain.
        while let Some(result) = tasks.join_next().await {
            if let Ok(completed) = result {
                self.settle(completed);
            }
        }
        for channel in self.selected.values_mut() {
            if matches!(channel.delivery, Delivery::Active) {
                channel.finish(Err(DeviceError::Unavailable));
            }
        }
        if let Some(dryers) = &mut self.dryers {
            dryers.interrupted();
        }
    }

    async fn drive(
        &mut self,
        mut changes: watch::Receiver<()>,
        reports: watch::Sender<Option<Refresh>>,
        tasks: &mut Writes,
    ) -> Result<(), JoinError> {
        let mut next = Instant::now();
        while changes.has_changed().is_ok() {
            tokio::select! {
                Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                    self.complete(result, tasks, &reports)?;
                    continue;
                }
                change = changes.changed() => if change.is_err() { break },
                () = sleep_until(next) => (),
            }
            changes.borrow_and_update();
            next = Instant::now() + self.source.provider().cadence();
            reports.send_replace(Some(self.poll(tasks).await?));
        }
        // Do not abort a possibly committing write or release its source
        // reservation just because the release is changing configuration.
        while let Some(result) = tasks.join_next().await {
            self.complete(result, tasks, &reports)?;
        }
        Ok(())
    }
}
