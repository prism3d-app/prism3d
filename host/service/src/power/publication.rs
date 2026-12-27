//! Polling owns the live clock. Each selected series has one ordered writer;
//! only its own backlog waits for that writer.

use std::{collections::VecDeque, sync::Arc};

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

use super::{Batch, PowerRefresh, Refresh, Source};

type Receipt = Result<WriteOutcome, DeviceError>;
type Writes = JoinSet<(Endpoint, Receipt)>;

struct Producer {
    writer: Box<dyn MeasurementWriter>,
    grant: ProducerGrant,
}

pub(super) struct Destination {
    producer: Arc<Producer>,
    accepted: Option<Sample>,
    active: bool,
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
            active: false,
            backlog: VecDeque::new(),
        }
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
        if self.active {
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
            (sample.target().endpoint, result)
        });
        self.active = true;
    }

    fn finish(&mut self, result: Receipt, source: &Source, tasks: &mut Writes) {
        self.active = false;
        if matches!(
            result,
            Err(DeviceError::Unavailable | DeviceError::Submission(WriteError::Unavailable))
        ) {
            // Try again at the next poll, not in a tight retry loop.
            return;
        }
        let finished = self.backlog.pop_front();
        if result.is_ok() {
            self.accepted = finished;
        }
        self.dispatch(source, tasks);
    }
}

impl PowerRefresh {
    async fn poll(&mut self, tasks: &mut Writes) -> Refresh {
        let Batch { status, samples } = self.source.poll().await.unwrap_or_else(|error| Batch {
            status: Err(error),
            samples: Vec::new(),
        });
        for sample in samples {
            if let Some(channel) = self.selected.get_mut(&sample.target().endpoint) {
                channel.record(sample);
            }
        }
        let mut report = Refresh {
            status,
            pending: Default::default(),
            writes: Default::default(),
        };
        for (&endpoint, channel) in &mut self.selected {
            channel.dispatch(&self.source, tasks);
            if channel.active {
                report.pending.insert(endpoint);
            }
        }
        report
    }

    async fn complete(
        &mut self,
        result: Result<(Endpoint, Receipt), JoinError>,
        tasks: &mut Writes,
        reports: &watch::Sender<Option<Refresh>>,
    ) -> Result<(), JoinError> {
        // An interrupted task is not a writer refusal. Stop scheduling, but
        // do not let dropping the JoinSet abort other outstanding commits.
        if result.is_err() {
            while tasks.join_next().await.is_some() {}
        }
        let (endpoint, receipt) = result?;
        let channel = self
            .selected
            .get_mut(&endpoint)
            .expect("selection is fixed while running");
        channel.finish(receipt, &self.source, tasks);
        reports.send_modify(|value| {
            let report = value.as_mut().expect("a poll precedes every publication");
            report.writes.insert(endpoint, receipt);
            if !channel.active {
                report.pending.remove(&endpoint);
            }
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
            next = Instant::now() + self.source.cadence();
            reports.send_replace(Some(self.poll(&mut tasks).await));
        }
        // Do not abort a possibly committing write or release its source
        // reservation just because the release is changing configuration.
        while let Some(result) = tasks.join_next().await {
            self.complete(result, &mut tasks, &reports).await?;
        }
        Ok(self)
    }
}
