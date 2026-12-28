//! A single worker owns the invocation future. The database is the queue;
//! notifications only shorten the wait for a new job or cancellation.

use std::{sync::Arc, time::Duration};

use prism3d_contracts::slicer_v1::{Engine, Failure, Output, Plate, PlateId, Progress};
use tokio::{
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

use crate::{
    Error, Jobs,
    model::{Attempt, Checksum, JobId, OUTPUT_BYTES, Record, ResultFile, State},
    ports::{Actor, Hold, Scope},
};

// An abandoned request can miss its wake after committing. Bound that delay.
const RECHECK: Duration = Duration::from_secs(5);
// Outer wall-clock backstop, including a stuck adapter.
const DEADLINE: Duration = Duration::from_secs(30 * 60);
// Bound diagnostics stored in each status document, independently of file size.
const MESSAGE_BYTES: usize = 64 * 1024;

/// Non-cloneable worker. The release drops its future on shutdown. The next
/// mount can tell a genuinely interrupted plate from a queued or cancelled one.
pub struct Worker {
    jobs: Arc<Jobs>,
}

#[derive(Clone, Copy)]
struct Work {
    id: JobId,
    plate: PlateId,
    attempt: Attempt,
}

impl Worker {
    pub(super) fn new(jobs: Arc<Jobs>) -> Self {
        Self { jobs }
    }

    /// Run until the release shuts down or a persistent store operation fails.
    /// # Errors
    /// The release must supervise store failures, never discard pending work.
    pub async fn run(mut self) -> Result<(), Error> {
        loop {
            if !self.step().await? {
                tokio::select! {
                    () = self.jobs.wake.notified() => {},
                    () = sleep(RECHECK) => {},
                }
            }
        }
    }

    /// Reclaim expired temporary jobs and run at most one pending plate.
    /// # Errors
    /// Returns a store failure; individual tool failures settle only their plate.
    pub async fn step(&mut self) -> Result<bool, Error> {
        let Some((record, work)) = self.next().await? else {
            return Ok(false);
        };
        let result = self.execute(&record, work).await?;
        if let Some(result) = result {
            self.publish(&record, work, result).await?;
        }
        Ok(true)
    }

    async fn next(&self) -> Result<Option<(Record, Work)>, Error> {
        let _gate = self.jobs.gate.lock().await;
        self.jobs.store.expire(self.jobs.access.now()).await?;
        let Some(mut record) = self.jobs.store.list(None).await?.pop() else {
            return Ok(None);
        };
        let job = &mut record.job;
        let plate = job
            .plates
            .iter_mut()
            .find(|p| p.state.pending())
            .ok_or(Error::Integrity)?;
        let work = Work {
            id: job.request.id,
            plate: plate.id,
            attempt: job.attempt,
        };
        plate.restarted |= matches!(plate.state, State::Running(_));
        plate.state = State::Running(Progress::default());
        self.jobs.store.update(&record, None).await?;
        Ok(Some((record, work)))
    }

    async fn admission(&self, record: &Record) -> Result<Hold, Failure> {
        let request = &record.job.request;
        self.jobs
            .hold(
                Actor::Worker(record.authority),
                Scope::Slice(request.source, &request.printer),
            )
            .await
            .and_then(|hold| hold.verify(record.authority))
            .map_err(|error| {
                tracing::warn!(%error,"cannot verify slice access");
                Failure::Access
            })
    }

    async fn execute(
        &self,
        record: &Record,
        work: Work,
    ) -> Result<Option<Result<Output, Failure>>, Error> {
        let job = &record.job;
        let request = &job.request;
        let Ok(hold) = self.admission(record).await else {
            return Ok(Some(Err(Failure::Access)));
        };
        let installed = self.jobs.installed(request, job.server);
        if let Err(failure) = installed.require_version(&job.version) {
            return Ok(Some(Err(failure)));
        }
        let engine = self.jobs.engines.get(&job.server).ok_or(Error::Integrity)?;
        let input = job
            .plates
            .iter()
            .find(|p| p.id == work.plate)
            .ok_or(Error::Integrity)?;
        let bytes = self.jobs.store.bytes(work.id, work.plate, "input").await?;
        if Checksum::of(&bytes) != input.checksum {
            return Ok(Some(Err(Failure::InvalidInput)));
        }
        let plate = Plate {
            id: work.plate,
            target: request.printer.target.clone(),
            settings: request.settings.clone(),
            input: input.encoding.input(bytes),
        };
        self.invoke(work, engine.as_ref(), plate, hold).await
    }

    async fn invoke(
        &self,
        work: Work,
        engine: &dyn Engine,
        plate: Plate,
        hold: Hold,
    ) -> Result<Option<Result<Output, Failure>>, Error> {
        let (sender, mut receiver) = watch::channel(Progress::default());
        let report = |value| {
            sender.send_replace(value);
        };
        let deadline = Instant::now() + DEADLINE;
        let _gate = self.jobs.gate.lock().await;
        if self.running(work).await?.is_none() {
            return Ok(None);
        }
        let mut invocation = engine.slice(plate, &report);
        // Check admission through launch, not for an entire half-hour slice.
        let first =
            std::future::poll_fn(|cx| std::task::Poll::Ready(invocation.as_mut().poll(cx))).await;
        drop(hold);
        drop(_gate);
        if let std::task::Poll::Ready(result) = first {
            return Ok(Some(result));
        }
        loop {
            tokio::select! {
                biased;
                () = sleep_until(deadline) => return Ok(Some(Err(Failure::Timeout))),
                result = &mut invocation => return Ok(Some(result)),
                () = self.jobs.wake.notified() => {},
                _ = receiver.changed() => {},
                () = sleep(RECHECK) => {},
            }
            let progress = *receiver.borrow_and_update();
            let _gate = self.jobs.gate.lock().await;
            let Some(mut current) = self.running(work).await? else {
                return Ok(None);
            };
            let plate = current.job.plate(work.plate)?;
            if matches!(plate.state,State::Running(old) if progress > old) {
                plate.state = State::Running(progress);
                self.jobs.store.update(&current, None).await?;
            }
        }
    }

    // Under the gate, re-read instead of writing back a stale copy of siblings.
    async fn running(&self, work: Work) -> Result<Option<Record>, Error> {
        let Some(mut current) = self.jobs.store.find(work.id).await? else {
            return Ok(None);
        };
        Ok((current.job.attempt == work.attempt
            && matches!(current.job.plate(work.plate)?.state, State::Running(_)))
        .then_some(current))
    }

    async fn publish(
        &self,
        original: &Record,
        work: Work,
        result: Result<Output, Failure>,
    ) -> Result<(), Error> {
        let admission = self.admission(original).await;
        let _gate = self.jobs.gate.lock().await;
        let Some(mut current) = self.running(work).await? else {
            return Ok(());
        };
        let plate = current.job.plate(work.plate)?;
        let result = result.and_then(check);
        let bytes = match (&admission, result) {
            (Err(_), _) => {
                plate.state = State::Failed(Failure::Access);
                None
            }
            (Ok(_), Err(reason)) => {
                plate.state = State::Failed(reason);
                None
            }
            (Ok(_), Ok(output)) => {
                plate.state = State::Sliced(ResultFile {
                    summary: output.summary,
                    checksum: Checksum::of(&output.bytes),
                });
                Some((work.plate, output.bytes))
            }
        };
        current.job.finish(self.jobs.access.now());
        self.jobs.store.update(&current, bytes).await
    }
}

fn check(output: Output) -> Result<Output, Failure> {
    let summary = serde_json::to_vec(&output.summary).map_err(|_| Failure::InvalidOutput)?;
    if output.bytes.is_empty() {
        Err(Failure::InvalidOutput)
    } else if output.bytes.len() > OUTPUT_BYTES || summary.len() > MESSAGE_BYTES {
        Err(Failure::Limit)
    } else {
        Ok(output)
    }
}
