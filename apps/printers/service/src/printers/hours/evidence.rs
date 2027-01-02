use chrono::{DateTime, TimeDelta, Utc};
use uuid::Uuid;

use crate::database::{Pool, Transaction};
use crate::numbers;
use crate::printers::status::PrinterStatus;

use super::{
    HoursStore,
    store::{self, Receipt, Snapshot},
};

/// Persist each newly proven duration, but keep just a checkpoint per minute of a growing job.
/// An unchanged (idle or paused) observation need not re-confirm its value every poll.
const CHECKPOINT: TimeDelta = TimeDelta::minutes(1);
/// A stalled session must not join an earlier checkpoint and a late one into a covered span.
const MAX_SPAN_GAP: TimeDelta = TimeDelta::minutes(2);

#[derive(Clone, Copy)]
pub(in crate::printers) struct Reported {
    duration_ms: i64,
    jobs: i64,
}

impl Reported {
    pub(in crate::printers) fn new(seconds: f64, jobs: i64) -> Option<Self> {
        Some(Self {
            duration_ms: millis(seconds)?,
            jobs: (jobs >= 0).then_some(jobs)?,
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::printers) struct JobCounter {
    key: String,
    duration_ms: i64,
    terminal: bool,
}

pub(in crate::printers) enum Evidence {
    /// This poll did not make a scheduled read; it does not end an observation span.
    Deferred,
    /// No evidence was available. A later reading may not bridge this gap.
    Unavailable,
    Reported(Reported),
    Job(JobCounter),
    Idle,
}

impl Evidence {
    pub(in crate::printers) fn job(protocol: &str, status: &PrinterStatus) -> Self {
        let terminal = match status.job_state.as_deref() {
            Some("complete" | "cancelled" | "error") => true,
            Some("printing" | "paused") => false,
            Some("standby")
                if !status
                    .readings
                    .as_ref()
                    .is_some_and(|r| r.details.job_state_fallback) =>
            {
                return Self::Idle;
            }
            _ => return Self::Unavailable,
        };
        let Some((id, duration_ms)) = status
            .job_id
            .as_deref()
            .zip(status.print_duration.and_then(millis))
        else {
            return Self::Unavailable;
        };
        // A file name, percent or estimate cannot identify a physical print or measure its time.
        if id.is_empty() || id.len() > 128 || !id.bytes().all(|c| c.is_ascii_alphanumeric()) {
            return Self::Unavailable;
        }
        Self::Job(JobCounter {
            key: format!("{protocol}:{id}"),
            duration_ms,
            terminal,
        })
    }
}

pub(in crate::printers) fn millis(seconds: f64) -> Option<i64> {
    if seconds < 0.0 {
        return None;
    }
    numbers::truncated(seconds * 1_000.0)
}

pub(super) struct Sample {
    evidence: Evidence,
    stream: Uuid,
    at: DateTime<Utc>,
}

/// A session may confirm unchanged evidence only while its observation stream is continuous.
pub(in crate::printers) struct Watcher {
    stream: Uuid,
    checkpoint: Option<Checkpoint>,
}

impl Default for Watcher {
    fn default() -> Self {
        Self {
            stream: Uuid::new_v4(),
            checkpoint: None,
        }
    }
}

struct Checkpoint {
    at: DateTime<Utc>,
    job: Option<JobCounter>,
}

impl Watcher {
    pub(in crate::printers) fn interrupt(&mut self) {
        if self.checkpoint.take().is_some() {
            self.stream = Uuid::new_v4();
        }
    }

    pub(super) fn accept(&mut self, evidence: Evidence, at: DateTime<Utc>) -> Option<Sample> {
        let job = match &evidence {
            Evidence::Deferred => return None,
            Evidence::Unavailable => {
                self.interrupt();
                return None;
            }
            Evidence::Reported(_) | Evidence::Idle => None,
            Evidence::Job(job) => Some(job),
        };
        if !matches!(evidence, Evidence::Reported(_))
            && self
                .checkpoint
                .as_ref()
                .is_some_and(|last| last.job.as_ref() == job && at - last.at < CHECKPOINT)
        {
            return None;
        }
        self.checkpoint = Some(Checkpoint {
            at,
            job: job.cloned(),
        });
        Some(Sample {
            evidence,
            stream: self.stream,
            at,
        })
    }
}

pub(super) async fn observe(
    pool: &Pool,
    printer: Uuid,
    binding: Uuid,
    sample: Sample,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin_read_committed().await?;
    // Same order as a maintenance mutation: compatible equipment lock, then hours lock.
    if !crate::printers::store::hold_session(&mut tx, printer, binding).await? {
        return Ok(false);
    }
    HoursStore::lock(&mut tx, printer).await?;
    let previous = store::latest((&mut tx).into(), printer, None).await?;
    // An already accepted or delayed poll must not change counters or historical coverage.
    if previous
        .as_ref()
        .is_some_and(|row| sample.at <= row.through_at)
    {
        return Ok(false);
    }
    let mut next = previous
        .clone()
        .unwrap_or_else(|| Snapshot::empty(printer, sample.at));
    let continued = next.stream == Some(sample.stream)
        && next.binding == Some(binding)
        && sample.at - next.through_at <= MAX_SPAN_GAP;
    if !apply(&mut tx, &mut next, &sample, binding, continued).await? {
        return Ok(false);
    }
    let mut reading = next.reading();
    reading.reported_at = None;
    let changed = previous.as_ref().is_none_or(|old| {
        let mut old = old.reading();
        old.reported_at = None;
        old != reading
    });
    next.through_at = sample.at;
    save(
        &mut tx,
        previous.as_ref().filter(|_| continued),
        next,
        sample,
        binding,
    )
    .await?;
    tx.commit().await?;
    Ok(changed)
}

async fn save(
    tx: &mut Transaction<'_>,
    continued: Option<&Snapshot>,
    mut next: Snapshot,
    sample: Sample,
    binding: Uuid,
) -> sqlx::Result<()> {
    if continued.is_some_and(|old| same_checkpoint(old, &next)) {
        return store::extend(tx, &next).await;
    }
    next.stream = Some(sample.stream);
    next.binding = Some(binding);
    next.from_at = sample.at;
    if let Some(old) = continued.filter(|old| rolling_checkpoint(old, &sample)) {
        store::advance_checkpoint(tx, old.from_at, &next).await
    } else {
        store::append(tx, &next).await
    }
}

fn rolling_checkpoint(old: &Snapshot, sample: &Sample) -> bool {
    let Evidence::Job(job) = &sample.evidence else {
        return false;
    };
    let minute = |at: DateTime<Utc>| at.timestamp().div_euclid(CHECKPOINT.num_seconds());
    !job.terminal
        && old.job_key.as_deref() == Some(&job.key)
        && old.from_at == old.through_at
        && minute(old.from_at) == minute(sample.at)
}

fn same_checkpoint(old: &Snapshot, new: &Snapshot) -> bool {
    old.progress_ms == new.progress_ms
        && old.observed_ms == new.observed_ms
        && old.reported_ms == new.reported_ms
        && old.reported_jobs == new.reported_jobs
        && old.job_key == new.job_key
}

async fn apply(
    tx: &mut Transaction<'_>,
    next: &mut Snapshot,
    sample: &Sample,
    binding: Uuid,
    continued: bool,
) -> sqlx::Result<bool> {
    match &sample.evidence {
        Evidence::Reported(reported) => {
            report(next, *reported, binding, sample.at);
            Ok(true)
        }
        // The aggregate includes finished, failed and canceled jobs. Falling back to any of
        // their individual times after it is anchored risks double counting on recovery.
        Evidence::Job(job) if next.reported_ms.is_none() => {
            job_time(tx, next, job, sample.at, continued).await
        }
        Evidence::Idle if next.reported_ms.is_none() && next.reading().seconds.is_some() => {
            next.job_key = None;
            Ok(true)
        }
        Evidence::Deferred | Evidence::Unavailable | Evidence::Job(_) | Evidence::Idle => Ok(false),
    }
}

fn report(next: &mut Snapshot, reported: Reported, binding: Uuid, at: DateTime<Utc>) {
    if next.binding == Some(binding)
        && let Some((last, jobs)) = next.reported_ms.zip(next.reported_jobs)
        && reported.duration_ms >= last
        && reported.jobs >= jobs
    {
        next.advance(reported.duration_ms - last, next.reported_at);
    }
    // A counter that regresses establishes a new anchor, not when it reset or
    // how much of the new total was printed after the last maintenance work.
    next.job_key = None;
    next.reported_ms = Some(reported.duration_ms);
    next.reported_jobs = Some(reported.jobs);
    next.reported_at = Some(at);
}

async fn job_time(
    tx: &mut Transaction<'_>,
    next: &mut Snapshot,
    job: &JobCounter,
    at: DateTime<Utc>,
    continued: bool,
) -> sqlx::Result<bool> {
    let previous = store::receipt(tx, next.printer_id, &job.key).await?;
    if previous.is_some_and(|last| last.terminal || job.duration_ms < last.duration_ms) {
        // A reused native ID cannot prove a second print. A replayed older counter cannot
        // open a new receipt or reduce its high water mark.
        return Ok(false);
    }
    store::remember(
        tx,
        next.printer_id,
        &job.key,
        Receipt {
            duration_ms: job.duration_ms,
            observed_at: at,
            terminal: job.terminal,
        },
    )
    .await?;
    let delta = previous.map_or(job.duration_ms, |last| job.duration_ms - last.duration_ms);
    next.observed_ms = Some(next.observed_ms.unwrap_or(0).saturating_add(delta));

    // A new native counter proves the job's total but not whether it printed before or
    // after a task's anchor. Count initial seconds as progress only after a continuous
    // observation of a distinct job or idle. Later increases in this receipt are proven.
    if previous.is_some()
        || (continued && !job.terminal && next.job_key.as_deref() != Some(&job.key))
    {
        next.advance(delta, previous.map(|last| last.observed_at));
    }
    next.job_key = Some(job.key.clone());
    Ok(true)
}
