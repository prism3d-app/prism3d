//! Persist a sampling batch for the current printer connection only.

use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, JoinType, OnConflict, Order, Query};
use uuid::Uuid;

use super::{ActiveJob, KEPT, Point, Sample};
use crate::database::{Pool, Transaction, query_pool, query_tx};
use crate::printers::store::{Connection, lock_binding};

/// Deletes a printer's samples, as when it is pointed at what may be another machine: in the same
/// transaction as that edit, after it. Its old session keeps nothing after, as `keep` waits on the
/// edit's lock and writes only for the connection the printer still has.
pub async fn clear(tx: &mut Transaction<'_>, id: Uuid) -> sqlx::Result<()> {
    let statement = Query::delete()
        .from_table("readings")
        .and_where(Expr::col("printer_id").eq(id))
        .take();
    query_tx!(tx, statement, query_with, execute).map(|_| ())
}

/// Keeps a sample's readings and deletes the printer's samples past the retention period. A
/// printer removed or pointed elsewhere meanwhile keeps nothing from this machine.
pub async fn keep(pool: &Pool, printer: &Connection, sample: Option<Sample>) {
    let Some(sample) = sample else {
        return;
    };
    if let Err(error) = keep_samples(pool, printer, sample).await {
        tracing::warn!(printer = %printer.id, %error, "readings were not kept");
    }
}

async fn keep_samples(pool: &Pool, printer: &Connection, sample: Sample) -> sqlx::Result<()> {
    // Reserve the SQLite writer or hold the PostgreSQL binding through
    // both operations. Even an expiry-only poll can arrive after replacement.
    let mut tx = pool.begin().await?;
    if !lock_binding(&mut tx, printer).await? {
        return tx.rollback().await;
    }
    let at = timestamp(sample.at)?;
    if !sample.readings.is_empty() {
        let mut insert = Query::insert();
        insert
            .into_table("readings")
            .columns(["printer_id", "at", "series", "value", "target"])
            .on_conflict(OnConflict::new().do_nothing().to_owned());
        for (series, value, target) in sample.readings {
            insert
                .values([
                    Expr::val(printer.id),
                    Expr::val(at),
                    Expr::val(series),
                    Expr::val(value),
                    Expr::val(target),
                ])
                .expect("each reading column has one value");
        }
        query_tx!(&mut tx, insert, query_with, execute)?;
    }
    let prune = Query::delete()
        .from_table("readings")
        .and_where(Expr::col("printer_id").eq(printer.id))
        .and_where(Expr::col("at").lt(timestamp(sample.at - KEPT)?))
        .take();
    query_tx!(&mut tx, prune, query_with, execute)?;
    tx.commit().await
}

fn timestamp(seconds: i64) -> sqlx::Result<DateTime<Utc>> {
    DateTime::from_timestamp(seconds, 0)
        .ok_or_else(|| sqlx::Error::Protocol("readings time out of range".into()))
}

fn epoch_seconds(at: DateTime<Utc>) -> i64 {
    // Preserve PostgreSQL's numeric-to-int8 rounding, including negative ties.
    let seconds = at.timestamp();
    let fraction = at.timestamp_subsec_micros();
    seconds + i64::from(fraction > 500_000 || fraction == 500_000 && seconds >= 0)
}

/// When the printer's open job was first seen, which outlasts a restart of the service.
pub(super) async fn open_job_start(
    pool: &Pool,
    id: Uuid,
    job: &ActiveJob,
) -> sqlx::Result<Option<i64>> {
    let statement = Query::select()
        .columns([
            ("jobs", "started_at"),
            ("jobs", "printer_job_id"),
            ("jobs", "name"),
        ])
        .from("jobs")
        .join(
            JoinType::InnerJoin,
            "printers",
            Expr::col(("jobs", "printer_id")).equals(("printers", "id")),
        )
        .and_where(Expr::col(("jobs", "printer_id")).eq(id))
        .and_where(
            Expr::col(("jobs", "observed_binding")).equals(("printers", "connection_revision")),
        )
        .and_where(Expr::col(("jobs", "ended_at")).is_null())
        .take();
    let row: Option<(DateTime<Utc>, Option<String>, Option<String>)> =
        query_pool!(pool, statement, query_as_with, fetch_optional)?;
    Ok(row.and_then(|(at, native, name)| {
        job.matches(native.as_deref(), name.as_deref())
            .then(|| epoch_seconds(at))
    }))
}

pub(super) async fn samples(
    pool: &Pool,
    id: Uuid,
    key: &str,
    from: i64,
) -> sqlx::Result<Vec<Point>> {
    let statement = Query::select()
        .columns(["at", "value", "target"])
        .from("readings")
        .and_where(Expr::col("printer_id").eq(id))
        .and_where(Expr::col("series").eq(key))
        .and_where(Expr::col("at").gte(timestamp(from)?))
        .order_by("at", Order::Asc)
        .take();
    let rows: Vec<(DateTime<Utc>, f64, Option<f64>)> =
        query_pool!(pool, statement, query_as_with, fetch_all)?;
    Ok(rows
        .into_iter()
        .map(|(at, value, target)| Point {
            at: epoch_seconds(at),
            value: Some(value),
            target,
        })
        .collect())
}
