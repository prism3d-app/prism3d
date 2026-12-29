use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Func, JoinType, OnConflict, Order, Query};
use uuid::Uuid;

use crate::database::{Engine, Read, Transaction, query_read, query_tx};

use super::{HoursReading, HoursSource};

const SNAPSHOTS: &str = "printer_hours_snapshots";
const JOBS: &str = "printer_hours_jobs";
const COLUMNS: [&str; 15] = [
    "printer_id",
    "from_at",
    "through_at",
    "stream",
    "binding",
    "job_key",
    "progress_ms",
    "observed_ms",
    "reported_ms",
    "reported_jobs",
    "reported_at",
    "baseline_seconds",
    "baseline_progress_ms",
    "baseline_at",
    "baseline_by",
];

#[derive(Clone, sqlx::FromRow)]
pub(super) struct Snapshot {
    pub printer_id: Uuid,
    pub from_at: DateTime<Utc>,
    pub through_at: DateTime<Utc>,
    pub stream: Option<Uuid>,
    pub binding: Option<Uuid>,
    pub job_key: Option<String>,
    pub progress_ms: i64,
    pub observed_ms: Option<i64>,
    pub reported_ms: Option<i64>,
    pub reported_jobs: Option<i64>,
    pub reported_at: Option<DateTime<Utc>>,
    pub baseline_seconds: Option<i64>,
    pub baseline_progress_ms: Option<i64>,
    pub baseline_at: Option<DateTime<Utc>>,
    pub baseline_by: Option<Uuid>,
}

impl Snapshot {
    pub fn empty(printer_id: Uuid, at: DateTime<Utc>) -> Self {
        Self {
            printer_id,
            from_at: at,
            through_at: at,
            stream: None,
            binding: None,
            job_key: None,
            progress_ms: 0,
            observed_ms: None,
            reported_ms: None,
            reported_jobs: None,
            reported_at: None,
            baseline_seconds: None,
            baseline_progress_ms: None,
            baseline_at: None,
            baseline_by: None,
        }
    }

    pub fn reading(&self) -> HoursReading {
        let reported = self.reported_ms.map(seconds);
        let (total, source) = match (self.baseline_seconds, self.baseline_progress_ms, reported) {
            (Some(base), Some(anchor), reported) => (
                Some(base.saturating_add(seconds(self.progress_ms.saturating_sub(anchor)))),
                if reported.is_some() {
                    HoursSource::Corrected
                } else {
                    HoursSource::Manual
                },
            ),
            (_, _, Some(raw)) => (Some(raw), HoursSource::Reported),
            _ => match self.observed_ms {
                Some(ms) => (Some(seconds(ms)), HoursSource::Observed),
                None => (None, HoursSource::Unknown),
            },
        };
        HoursReading {
            seconds: total,
            source,
            // Neither a resettable history total nor observed jobs certify lifetime coverage.
            partial: true,
            resettable: reported.is_some(),
            progress_seconds: total.map(|_| seconds(self.progress_ms)),
            reported_seconds: reported,
            reported_at: self.reported_at,
            baseline_seconds: self.baseline_seconds,
            baseline_by: self.baseline_by,
            baseline_at: self.baseline_at,
        }
    }

    pub fn advance(&mut self, delta: i64, since: Option<DateTime<Utc>>) {
        let before = self.progress_ms;
        self.progress_ms = before.saturating_add(delta);
        if let Some((anchor, at)) = self.baseline_progress_ms.zip(self.baseline_at)
            && since.is_some_and(|since| since < at)
        {
            // The new evidence proves overall progress, but not how much was already
            // included in the absolute reading the Admin entered between samples.
            self.baseline_progress_ms = Some(anchor + (self.progress_ms - before));
        }
    }
}

fn seconds(millis: i64) -> i64 {
    millis / 1_000
}

#[derive(Clone, Copy, sqlx::FromRow)]
pub(super) struct Receipt {
    pub duration_ms: i64,
    pub observed_at: DateTime<Utc>,
    pub terminal: bool,
}

pub(super) async fn lock(tx: &mut Transaction<'_>, printer: Uuid) -> sqlx::Result<()> {
    if tx.engine() == Engine::Sqlite {
        return Ok(());
    }
    // The maintenance writer can already hold SHARE on the printers row. A separate
    // transaction fence also serializes the first sample without promoting that lock.
    let key = Func::cust("hashtextextended")
        .arg(format!("prism3d:printer-hours:{printer}"))
        .arg(0_i64);
    let query = Query::select()
        .expr(Func::cust("pg_advisory_xact_lock").arg(key))
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}

pub(super) async fn latest(
    read: Read<'_, '_>,
    printer: Uuid,
    at: Option<DateTime<Utc>>,
) -> sqlx::Result<Option<Snapshot>> {
    let mut query = Query::select();
    query
        .columns(COLUMNS)
        .from(SNAPSHOTS)
        .and_where(Expr::col("printer_id").eq(printer))
        .order_by("from_at", Order::Desc)
        .limit(1);
    if let Some(at) = at {
        query.and_where(Expr::col("from_at").lte(at));
    }
    query_read!(read, query, query_as_with, fetch_optional)
}

pub(super) async fn current_many(
    read: Read<'_, '_>,
    printers: &[Uuid],
) -> sqlx::Result<BTreeMap<Uuid, HoursReading>> {
    let mut result = printers
        .iter()
        .map(|&id| (id, HoursReading::default()))
        .collect::<BTreeMap<_, _>>();
    if result.is_empty() {
        return Ok(result);
    }
    // Start from the selected printers, not all of their historical checkpoints.
    // This lets each correlated latest-row lookup stop at the first entry in the primary key.
    let scope = crate::printers::store::selected_ids(result.keys().copied());
    let last = Query::select()
        .column("from_at")
        .from(SNAPSHOTS)
        .and_where(Expr::col("printer_id").equals(("p", "id")))
        .order_by("from_at", Order::Desc)
        .limit(1)
        .take();
    let query = Query::select()
        .columns(COLUMNS.map(|column| ("s", column)))
        .from_subquery(scope, "p")
        .join_as(
            JoinType::InnerJoin,
            SNAPSHOTS,
            "s",
            Expr::col(("s", "printer_id"))
                .equals(("p", "id"))
                .and(Expr::col(("s", "from_at")).eq(Expr::SubQuery(None, Box::new(last.into())))),
        )
        .take();
    let rows: Vec<Snapshot> = query_read!(read, query, query_as_with, fetch_all)?;
    for row in rows {
        result.insert(row.printer_id, row.reading());
    }
    Ok(result)
}

pub(super) async fn append(tx: &mut Transaction<'_>, row: &Snapshot) -> sqlx::Result<()> {
    let insert = Query::insert()
        .into_table(SNAPSHOTS)
        .columns(COLUMNS)
        .values_panic([
            row.printer_id.into(),
            row.from_at.into(),
            row.through_at.into(),
            row.stream.into(),
            row.binding.into(),
            row.job_key.as_deref().into(),
            row.progress_ms.into(),
            row.observed_ms.into(),
            row.reported_ms.into(),
            row.reported_jobs.into(),
            row.reported_at.into(),
            row.baseline_seconds.into(),
            row.baseline_progress_ms.into(),
            row.baseline_at.into(),
            row.baseline_by.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map(drop)
}

pub(super) async fn extend(tx: &mut Transaction<'_>, row: &Snapshot) -> sqlx::Result<()> {
    let query = Query::update()
        .table(SNAPSHOTS)
        .value("through_at", row.through_at)
        .value("reported_at", row.reported_at)
        .and_where(Expr::col("printer_id").eq(row.printer_id))
        .and_where(Expr::col("from_at").eq(row.from_at))
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}

pub(super) async fn advance_checkpoint(
    tx: &mut Transaction<'_>,
    from: DateTime<Utc>,
    row: &Snapshot,
) -> sqlx::Result<()> {
    let query = Query::update()
        .table(SNAPSHOTS)
        .value("from_at", row.from_at)
        .value("through_at", row.through_at)
        .value("progress_ms", row.progress_ms)
        .value("observed_ms", row.observed_ms)
        .value("baseline_progress_ms", row.baseline_progress_ms)
        .and_where(Expr::col("printer_id").eq(row.printer_id))
        .and_where(Expr::col("from_at").eq(from))
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}

pub(super) async fn receipt(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    job: &str,
) -> sqlx::Result<Option<Receipt>> {
    let query = Query::select()
        .columns(["duration_ms", "observed_at", "terminal"])
        .from(JOBS)
        .and_where(Expr::col("printer_id").eq(printer))
        .and_where(Expr::col("job_key").eq(job))
        .take();
    query_tx!(tx, query, query_as_with, fetch_optional)
}

pub(super) async fn remember(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    job: &str,
    receipt: Receipt,
) -> sqlx::Result<()> {
    let query = Query::insert()
        .into_table(JOBS)
        .columns([
            "printer_id",
            "job_key",
            "duration_ms",
            "observed_at",
            "terminal",
        ])
        .values_panic([
            printer.into(),
            job.into(),
            receipt.duration_ms.into(),
            receipt.observed_at.into(),
            receipt.terminal.into(),
        ])
        .on_conflict(
            OnConflict::columns(["printer_id", "job_key"])
                .update_columns(["duration_ms", "observed_at", "terminal"])
                .to_owned(),
        )
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}
