//! Force a large, uncheckpointed fleet WAL and interrupt a tier transition.

use std::fs;
use std::path::Path;
use std::process::{Command, exit};
use std::time::Instant;

use rusqlite::OpenFlags;

use super::{Batch, Charts, Disk, Error, Plan, Trial, checkpoint, hours, tier, verify};
use crate::graph::ms;
use crate::layout::Window;
use crate::report;
use crate::sqlite;
use crate::workload::{DAY, HOUR, Workload};

const DIR: &str = "wal-fixture";
// Distinguish process exit inside the transaction from success or failure.
const INTERRUPTED: i32 = 79;
// A clean reopen or a few autocheckpoint cycles are not a large-WAL trial.
const MIN_WAL_BYTES: u64 = 64 * 1024 * 1024;
// A full raw day and six hours aged into summaries, including late ticks.
const COMMITTED: i64 = DAY + 6 * HOUR;
const FLEET: Trial = Trial {
    workload: Workload::Fleet,
    plan: Plan::Tiered,
};

pub(crate) fn wal_child() -> Result<(), Error> {
    let dir = Path::new(DIR);
    fs::create_dir(dir)?;
    let mut db = FLEET.plan.create(&dir.join("graph.db"))?;
    db.execute_batch("PRAGMA wal_autocheckpoint=0")?;
    for start in hours(0..COMMITTED) {
        let tx = db.transaction()?;
        Batch::new(FLEET.workload, start, 0).insert(&tx)?;
        if start >= DAY {
            tier::compact(&tx, start - DAY)?;
        }
        tx.commit()?;
    }
    let before = Disk::measure(dir)?;
    let tx = db.transaction()?;
    Batch::new(FLEET.workload, COMMITTED, 0).insert(&tx)?;
    tier::compact(&tx, COMMITTED - DAY)?;
    flush_uncommitted(dir, before, &tx)?;
    // No commit, rollback, checkpoint or connection close.
    exit(INTERRUPTED)
}

fn flush_uncommitted(
    dir: &Path,
    before: Disk,
    tx: &rusqlite::Transaction<'_>,
) -> Result<(), Error> {
    tx.cache_flush()?;
    if Disk::measure(dir)?.wal <= before.wal {
        return Err(Error::WalChild);
    }
    Ok(())
}

pub(super) fn recover() -> Result<(), Error> {
    let temp = tempfile::tempdir()?;
    let status = Command::new(std::env::current_exe()?)
        .arg("sqlite-wal-child")
        .current_dir(temp.path())
        .status()?;
    reopen(&temp.path().join(DIR), status.code())
}

fn reopen(dir: &Path, exit_code: Option<i32>) -> Result<(), Error> {
    if exit_code != Some(INTERRUPTED) {
        return Err(Error::WalChild);
    }
    let before = Disk::measure(dir)?;
    if before.wal < MIN_WAL_BYTES {
        return Err(Error::WalRecovery);
    }
    let start = Instant::now();
    let db = sqlite::connect(&dir.join("graph.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    // SQLite can defer WAL recovery until the first real read.
    db.query_row("SELECT 1 FROM graph LIMIT 1", [], |_| Ok(()))?;
    let reopen = start.elapsed();
    let chart = FLEET
        .plan
        .probe(&db, FLEET.workload, Window::Days7, COMMITTED)?;
    let first_chart = start.elapsed();
    let mut charts = Charts::new(FLEET.workload);
    for hour in hours(0..COMMITTED) {
        charts.add(&Batch::new(FLEET.workload, hour, 0));
    }
    charts.check(&chart)?;
    let rows = verify::retained(&db, FLEET, 0..COMMITTED)?;
    let truncate = checkpoint(&db)?;
    let after = checkpointed_disk(dir)?;
    report::line(format_args!(
        "sqlite_large_wal,fleet,{},{},{},{},{},{},{:.3},{:.3},{:.3},{}",
        COMMITTED / HOUR,
        before.db,
        before.wal,
        before.shm,
        rows.raw,
        rows.minutes,
        ms(reopen),
        ms(first_chart),
        ms(truncate),
        after.db
    ))?;
    Ok(())
}

pub(super) fn checkpointed_disk(dir: &Path) -> Result<Disk, Error> {
    let disk = Disk::measure(dir)?;
    if disk.wal != 0 {
        return Err(Error::WalNotTruncated);
    }
    Ok(disk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copying_pages_to_the_database_is_not_the_same_as_reclaiming_wal_space() {
        let temp = tempfile::tempdir().unwrap();
        let db = FLEET.plan.create(&temp.path().join("graph.db")).unwrap();
        db.execute_batch("PRAGMA wal_checkpoint(PASSIVE)").unwrap();
        assert!(matches!(
            checkpointed_disk(temp.path()),
            Err(Error::WalNotTruncated)
        ));
    }

    #[test]
    fn a_clean_checkpoint_cannot_be_reported_as_large_wal_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let db = FLEET.plan.create(&temp.path().join("graph.db")).unwrap();
        checkpoint(&db).unwrap();
        assert!(matches!(
            reopen(temp.path(), Some(79)),
            Err(Error::WalRecovery)
        ));
    }

    #[test]
    fn a_normal_exit_is_not_evidence_of_an_interrupted_transaction() {
        let temp = tempfile::tempdir().unwrap();
        assert!(matches!(reopen(temp.path(), Some(0)), Err(Error::WalChild)));
    }

    #[test]
    fn an_empty_transaction_does_not_exercise_rollback_of_spilled_frames() {
        let temp = tempfile::tempdir().unwrap();
        let mut db = FLEET.plan.create(&temp.path().join("graph.db")).unwrap();
        let before = Disk::measure(temp.path()).unwrap();
        let tx = db.transaction().unwrap();
        assert!(matches!(
            flush_uncommitted(temp.path(), before, &tx),
            Err(Error::WalChild)
        ));
    }
}
