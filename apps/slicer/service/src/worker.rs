//! A single worker owns the invocation future. The database is the queue;
//! notifications only shorten the wait for a new job or cancellation.

use std::{sync::Arc, time::Duration};

use prism3d_contracts::slicer_v2::{Failure, Invocation, Plate, PlateId, Progress};
use prism3d_contracts::storage::objects_v1::{ObjectId, StorageError};
use tokio::{
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

use crate::{
    Error, Jobs, VerifiedInput,
    files::{Generated, reference},
    model::{Attempt, Checksum, JobId, Record, ResultFile, State},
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
    input: ObjectId,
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
        let result = self.invoke(&record, work).await?;
        if let Some(result) = result {
            self.publish(work, result).await?;
        }
        Ok(true)
    }

    async fn next(&self) -> Result<Option<(Record, Work)>, Error> {
        let _gate = self.jobs.gate.lock().await;
        self.jobs.expire(self.jobs.access.now()).await?;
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
            input: self
                .jobs
                .store
                .object(job.request.id, plate.id, "input_id")
                .await?,
        };
        plate.restarted |= matches!(plate.state, State::Running(_));
        plate.state = State::Running(Progress::default());
        self.jobs.store.update(&record, None).await?;
        Ok(Some((record, work)))
    }

    async fn invoke(
        &self,
        record: &Record,
        work: Work,
    ) -> Result<Option<Result<Generated, Failure>>, Error> {
        let job = &record.job;
        let request = &job.request;
        let input = job
            .plates
            .iter()
            .find(|p| p.id == work.plate)
            .ok_or(Error::Integrity)?;
        let installed = self.jobs.installed(request, job.server, &input.settings);
        if let Err(failure) = installed.require_version(&job.version) {
            return Ok(Some(Err(failure)));
        }
        let engine = self.jobs.engines.get(&job.server).ok_or(Error::Integrity)?;
        let (sender, mut receiver) = watch::channel(Progress::default());
        let report = |value| {
            sender.send_replace(value);
        };
        let deadline = Instant::now() + DEADLINE;
        let verify = async {
            self.jobs
                .files
                .open(reference(work.input, input.input_bytes, input.checksum))
                .await
                .map(VerifiedInput)
                .map_err(|error| match error {
                    StorageError::Missing | StorageError::Unverified => Failure::InvalidInput,
                    _ => Failure::Stopped,
                })
        };
        let verified = match self.watch(work, deadline, &mut receiver, verify).await? {
            Some(Ok(stream)) => stream,
            Some(Err(failure)) => return Ok(Some(Err(failure))),
            None => return Ok(None),
        };
        let plate = Plate {
            id: work.plate,
            target: record.job.request.printer.target.clone(),
            settings: input.settings.clone(),
            encoding: input.encoding,
            input_bytes: input.input_bytes,
            sha256: input.checksum.0,
            input: verified,
        };
        let _gate = self.jobs.gate.lock().await;
        if self.running(work).await?.is_none() {
            return Ok(None);
        }
        let mut invocation = Box::pin(self.transfer(engine.slice(plate, &report)));
        // Serialize launch against cancellation, not the entire slice.
        let first =
            std::future::poll_fn(|cx| std::task::Poll::Ready(invocation.as_mut().poll(cx))).await;
        drop(_gate);
        if let std::task::Poll::Ready(result) = first {
            return Ok(Some(result));
        }
        self.watch(work, deadline, &mut receiver, invocation).await
    }

    async fn watch<T>(
        &self,
        work: Work,
        deadline: Instant,
        receiver: &mut watch::Receiver<Progress>,
        operation: impl Future<Output = Result<T, Failure>>,
    ) -> Result<Option<Result<T, Failure>>, Error> {
        tokio::pin!(operation);
        loop {
            tokio::select! {
                biased;
                () = sleep_until(deadline) => return Ok(Some(Err(Failure::Timeout))),
                result = &mut operation => return Ok(Some(result)),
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

    async fn transfer(&self, invocation: Invocation<'_>) -> Result<Generated, Failure> {
        let output = invocation.await?;
        let summary = serde_json::to_vec(&output.summary).or(Err(Failure::InvalidOutput))?;
        if summary.len() > MESSAGE_BYTES {
            return Err(Failure::Limit);
        }
        self.jobs.receive(output).await
    }

    async fn publish(&self, work: Work, result: Result<Generated, Failure>) -> Result<(), Error> {
        let _gate = self.jobs.gate.lock().await;
        let Some(mut current) = self.running(work).await? else {
            return Ok(());
        };
        let plate = current.job.plate(work.plate)?;
        let object = match result {
            Err(reason) => {
                plate.state = State::Failed(reason);
                None
            }
            Ok(output) => {
                let saved = output.file.publish();
                plate.state = State::Sliced(ResultFile {
                    size: saved.content.bytes,
                    summary: output.summary,
                    checksum: Checksum(saved.content.sha256),
                });
                Some((work.plate, saved.object))
            }
        };
        current.job.finish(self.jobs.access.now());
        self.jobs.store.update(&current, object).await?;
        self.jobs
            .store
            .sweep(self.jobs.files.as_ref(), self.jobs.access.now())
            .await
    }
}
