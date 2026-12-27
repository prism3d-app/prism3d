//! Summarize measured rounds, not preload, verification or child startup.

use std::time::Duration;

use super::verify::Rows;
use super::{Batch, Commit, Disk, Error, Probe, Round, Trial};
use crate::graph::ms;
use crate::layout::Window;
use crate::report;
use crate::workload::HOUR;

pub(super) fn headers() -> Result<(), Error> {
    for fields in [
        "sqlite_churn,workload,layout,hours,current,late,write_ms,write_p95_ms,write_acquire_ms,late_insert_ms,compacted,minutes_created,compact_ms,pruned,prune_ms,maintenance_acquire_ms,elapsed_ms",
        "sqlite_churn_read,workload,layout,window_hours,checked,overlap_ingest,overlap_compact,overlap_prune,overlap_reader,p50_ms,p95_ms,ingest_p95_ms",
        "sqlite_churn_disk,workload,layout,initial_db_bytes,peak_db_bytes,peak_wal_bytes,peak_shm_bytes,max_wal_bytes,final_db_bytes,checkpoint_ms,raw,minutes,late_on_minutes,unavailable",
        "sqlite_large_wal,workload,committed_hours,db_bytes,wal_bytes,shm_bytes,raw,minutes,reopen_first_row_ms,reopen_first_chart_ms,checkpoint_ms,final_db_bytes",
    ] {
        report::line(format_args!("columns,{fields}"))?;
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct Metrics {
    current: usize,
    late: usize,
    writes: Vec<Duration>,
    acquire: Duration,
    late_insert: Duration,
    compacted: usize,
    minutes: usize,
    compact: Duration,
    pruned: usize,
    prune: Duration,
    maintenance_acquire: Duration,
    reads: [Reads; 2],
    peak: Disk,
    max_wal: u64,
}

#[derive(Default)]
struct Reads {
    times: Vec<Duration>,
    ingest: Vec<Duration>,
    compact: usize,
    prune: usize,
    other: usize,
}

impl<T> Commit<T> {
    fn overlaps(&self, probe: &Probe) -> bool {
        // Don't count waiting for the other writer as doing work.
        self.elapsed.start + self.acquire < probe.elapsed.end
            && probe.elapsed.start < self.elapsed.end
    }

    fn duration(&self) -> Duration {
        self.elapsed.end - self.elapsed.start
    }
}

impl Metrics {
    fn observe(&mut self, disk: Disk) {
        self.max_wal = self.max_wal.max(disk.wal);
        if disk.total() > self.peak.total() {
            self.peak = disk;
        }
    }

    pub(super) fn record(&mut self, batch: &Batch, round: &Round) {
        self.current += batch.current.len();
        self.late += batch.late.len();
        self.writes.push(round.write.duration());
        self.acquire += round.write.acquire;
        self.late_insert += round.write.result;
        self.observe(round.write.disk);
        if let Some(compact) = &round.compact {
            self.compacted += compact.result.0;
            self.minutes += compact.result.1;
            self.compact += compact.duration();
            self.maintenance_acquire += compact.acquire;
            self.observe(compact.disk);
        }
        self.pruned += round.prune.result;
        self.prune += round.prune.duration();
        self.maintenance_acquire += round.prune.acquire;
        self.observe(round.prune.disk);
        let [short, long] = &round.probes;
        for (reads, (probe, other)) in self.reads.iter_mut().zip([(short, long), (long, short)]) {
            let time = probe.elapsed.end - probe.elapsed.start;
            reads.times.push(time);
            if round.write.overlaps(probe) {
                reads.ingest.push(time);
            }
            if round.compact.as_ref().is_some_and(|c| c.overlaps(probe)) {
                reads.compact += 1;
            }
            reads.prune += usize::from(round.prune.overlaps(probe));
            reads.other += usize::from(
                probe.elapsed.start < other.elapsed.end && other.elapsed.start < probe.elapsed.end,
            );
        }
    }

    pub(super) fn print(
        mut self,
        trial: Trial,
        (initial, final_disk): (Disk, Disk),
        elapsed: Duration,
        truncate: Duration,
        rows: Rows,
    ) -> Result<(), Error> {
        let workload = trial.workload.name();
        let layout = trial.plan.name();
        self.writes.sort_unstable();
        report::line(format_args!(
            "sqlite_churn,{workload},{layout},{},{},{},{:.3},{},{:.3},{:.3},{},{},{:.3},{},{:.3},{:.3},{:.3}",
            self.writes.len(),
            self.current,
            self.late,
            ms(self.writes.iter().sum()),
            percentile(&self.writes, 95),
            ms(self.acquire),
            ms(self.late_insert),
            self.compacted,
            self.minutes,
            ms(self.compact),
            self.pruned,
            ms(self.prune),
            ms(self.maintenance_acquire),
            ms(elapsed)
        ))?;
        for (window, mut reads) in Window::ALL.into_iter().zip(self.reads) {
            reads.times.sort_unstable();
            reads.ingest.sort_unstable();
            report::line(format_args!(
                "sqlite_churn_read,{workload},{layout},{},{},{},{},{},{},{},{},{}",
                window.seconds() / HOUR,
                reads.times.len(),
                reads.ingest.len(),
                reads.compact,
                reads.prune,
                reads.other,
                percentile(&reads.times, 50),
                percentile(&reads.times, 95),
                percentile(&reads.ingest, 95)
            ))?;
        }
        report::line(format_args!(
            "sqlite_churn_disk,{workload},{layout},{},{},{},{},{},{},{:.3},{},{},{},{}",
            initial.db,
            self.peak.db,
            self.peak.wal,
            self.peak.shm,
            self.max_wal,
            final_disk.db,
            ms(truncate),
            rows.raw,
            rows.minutes,
            rows.overlay,
            rows.unavailable
        ))?;
        Ok(())
    }
}

// Nearest rank; no overlap means no measurement, not zero latency.
fn percentile(sorted: &[Duration], percent: usize) -> String {
    if sorted.is_empty() {
        return String::new();
    }
    let rank = (sorted.len() * percent).div_ceil(100);
    format!("{:.3}", ms(sorted[rank - 1]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_report_distinguishes_no_overlap_from_zero_and_rounds_rank_up() {
        assert_eq!(percentile(&[], 95), "");
        let times: Vec<_> = (0..21).map(Duration::from_millis).collect();
        assert_eq!(percentile(&times, 95).parse::<f64>().unwrap(), 19.0);
    }
}
