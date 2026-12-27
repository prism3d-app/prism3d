//! Race a rolling graph writer against maintenance and two pinned WAL readers.

mod metrics;
#[cfg(test)]
mod tests;
mod verify;
mod wal;

use std::ops::Range;
use std::path::Path;
use std::sync::Barrier;
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};

use super::{Disk, Error, Plan, Probe, checkpoint, prune_hour, tier};
use crate::layout::{Layout, Window};
use crate::report;
use crate::sqlite;
use crate::workload::{DAY, END, HOUR, Sample, Workload};
use metrics::Metrics;
use verify::Charts;

pub(crate) use wal::wal_child;

// Start with one full retention window. Repeat the fixture with increasing
// timestamps so a complete eight-day cycle runs under eviction pressure.
const KEEP: i64 = 7 * DAY;
const FIRST: i64 = END - KEEP;
const FINISH: i64 = END * 2;
// The first tick arrives one batch *after* this hour's only compaction pass.
const DELAY: i64 = DAY + HOUR;

fn hours(range: Range<i64>) -> impl Iterator<Item = i64> {
    (range.start / HOUR..range.end / HOUR).map(|hour| hour * HOUR)
}

#[derive(Clone, Copy)]
struct Trial {
    workload: Workload,
    plan: Plan,
}

struct Batch {
    start: i64,
    current: Vec<Sample>,
    late: Vec<Sample>,
}

impl Batch {
    fn new(workload: Workload, start: i64, first: i64) -> Self {
        let late = if start - DELAY >= first {
            generated(workload, start - DELAY..start - DELAY + 1)
        } else {
            Vec::new()
        };
        Self {
            start,
            current: generated(workload, start + 1..start + HOUR),
            late,
        }
    }

    fn insert(&self, tx: &Transaction<'_>) -> rusqlite::Result<Duration> {
        sqlite::insert(tx, Layout::Samples, &self.current)?;
        // A late tick stays raw even alongside an already sealed minute.
        let timer = Instant::now();
        sqlite::insert(tx, Layout::Samples, &self.late)?;
        Ok(timer.elapsed())
    }
}

fn generated(workload: Workload, range: Range<i64>) -> Vec<Sample> {
    let offset = range.start / END * END;
    let mut rows = workload.samples(range.start - offset..range.end - offset);
    for row in &mut rows {
        row.second += offset;
    }
    rows
}

struct Commit<T> {
    elapsed: Range<Instant>,
    acquire: Duration,
    disk: Disk,
    result: T,
}

fn commit<T>(
    db: &mut Connection,
    dir: &Path,
    work: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
) -> Result<Commit<T>, Error> {
    let start = Instant::now();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let acquire = start.elapsed();
    let result = work(&tx)?;
    tx.commit()?;
    Ok(Commit {
        elapsed: start..Instant::now(),
        acquire,
        disk: Disk::measure(dir)?,
        result,
    })
}

struct Round {
    write: Commit<Duration>,
    compact: Option<Commit<(usize, usize)>>,
    prune: Commit<usize>,
    probes: [Probe; 2],
}

struct Connections<'a> {
    dir: &'a Path,
    writer: Connection,
    maintenance: Connection,
    short: Connection,
    long: Connection,
}

impl<'a> Connections<'a> {
    fn open(dir: &'a Path, plan: Plan) -> Result<Self, Error> {
        let path = dir.join("graph.db");
        let writer = plan.create(&path)?;
        let maintenance = sqlite::connect(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        maintenance.execute_batch("PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000;")?;
        Ok(Self {
            dir,
            writer,
            maintenance,
            short: sqlite::connect(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?,
            long: sqlite::connect(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?,
        })
    }

    fn preload(&mut self, trial: Trial, charts: &mut Charts) -> Result<Disk, Error> {
        for start in hours(FIRST..END) {
            let batch = Batch::new(trial.workload, start, FIRST);
            let tx = self.writer.transaction()?;
            batch.insert(&tx)?;
            if matches!(trial.plan, Plan::Tiered) && start >= FIRST + DAY {
                tier::compact(&tx, start - DAY)?;
            }
            tx.commit()?;
            charts.add(&batch);
        }
        checkpoint(&self.writer)?;
        wal::checkpointed_disk(self.dir)
    }

    fn round(&mut self, trial: Trial, batch: &Batch) -> Result<Round, Error> {
        // BEGIN alone is deferred. Pin both snapshots before late writes and
        // eviction can change the answer, then race the actual chart queries.
        for db in [&self.short, &self.long] {
            db.execute_batch("BEGIN; SELECT 1 FROM graph LIMIT 1;")?;
        }
        let gate = Barrier::new(4);
        let start = batch.start;
        let dir = self.dir;
        let read = |db: &mut Connection, window| {
            gate.wait();
            let probe = trial.plan.probe(db, trial.workload, window, start)?;
            db.execute_batch("ROLLBACK")?;
            Ok::<_, rusqlite::Error>(probe)
        };
        thread::scope(|scope| {
            let short = scope.spawn(|| read(&mut self.short, Window::Hours6));
            let long = scope.spawn(|| read(&mut self.long, Window::Days7));
            let worker = scope.spawn(|| {
                gate.wait();
                let db = &mut self.maintenance;
                let compact = match trial.plan {
                    Plan::Tiered => Some(commit(db, dir, |tx| tier::compact(tx, start - DAY))?),
                    Plan::Uniform(_) => None,
                };
                let prune = commit(db, dir, |tx| prune_hour(tx, trial.plan, start - KEEP))?;
                Ok::<_, Error>((compact, prune))
            });
            gate.wait();
            let write = commit(&mut self.writer, dir, |tx| batch.insert(tx));
            let (compact, prune) = worker.join().map_err(|_panic| Error::MaintenancePanic)??;
            Ok::<_, Error>(Round {
                write: write?,
                compact,
                prune,
                probes: [
                    short.join().map_err(|_panic| Error::ReaderPanic)??,
                    long.join().map_err(|_panic| Error::ReaderPanic)??,
                ],
            })
        })
    }
}

pub(crate) fn run(cases: &[Workload]) -> Result<(), Error> {
    report::line(format_args!("sqlite_version,{}", rusqlite::version()))?;
    metrics::headers()?;
    for &workload in cases {
        for plan in [Plan::Uniform(Layout::Samples), Plan::Tiered] {
            replay(Trial { workload, plan })?;
        }
    }
    wal::recover()
}

fn replay(trial: Trial) -> Result<(), Error> {
    let dir = tempfile::tempdir()?;
    let mut db = Connections::open(dir.path(), trial.plan)?;
    let mut charts = Charts::new(trial.workload);
    let initial = db.preload(trial, &mut charts)?;
    let mut metrics = Metrics::default();
    let timer = Instant::now();
    for start in hours(END..FINISH) {
        let batch = Batch::new(trial.workload, start, FIRST);
        let round = db.round(trial, &batch)?;
        for probe in &round.probes {
            charts.check(probe)?;
        }
        metrics.record(&batch, &round);
        charts.add(&batch);
    }
    let elapsed = timer.elapsed();
    let truncate = checkpoint(&db.writer)?;
    let final_disk = wal::checkpointed_disk(dir.path())?;
    let rows = verify::retained(&db.writer, trial, FINISH - KEEP..FINISH)?;
    metrics.print(trial, (initial, final_disk), elapsed, truncate, rows)
}
