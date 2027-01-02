//! Re-read attribution through the job-scoped Filament port. No peer read
//! spans a Machines transaction, and a later answer replaces a contribution.

use std::{collections::HashMap, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::filament::abrasiveness_v1::{
    MachinesWearGrant, ReadError, UsageEvidence, WearReader,
};
use sea_query::{Expr, ExprTrait, JoinType, Order, Query};
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use uuid::Uuid;

use crate::database::{Pool, Transaction, query_pool, query_tx};

use super::WEAR;

const RETRY: TimeDelta = TimeDelta::minutes(1);
const SETTLED_RECHECK: TimeDelta = TimeDelta::hours(1);
const RECENT: TimeDelta = TimeDelta::minutes(15);

#[derive(Serialize, Deserialize)]
struct Witness {
    source: Uuid,
    facts: Vec<Uuid>,
}

pub(super) async fn enqueue(
    tx: &mut Transaction<'_>,
    job: Uuid,
    facts: Vec<Uuid>,
) -> sqlx::Result<()> {
    let source = Query::select()
        .column("source")
        .from("machines_usage_stream")
        .and_where(Expr::col("singleton"))
        .take();
    let source = query_tx!(tx, source, query_scalar_with, fetch_one)?;
    let witness = serde_json::to_value(Witness { source, facts })
        .map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
    let write = Query::update()
        .table(WEAR)
        .value("abrasive_witness", witness)
        .value("abrasive_check_after", tx.now())
        .and_where(Expr::col("job_id").eq(job))
        // There is one proven route for this job. A missing or moved nozzle
        // never received its estimated weight, and must not be scheduled.
        .and_where(Expr::col("planned_filament_mg").is_not_null())
        .take();
    query_tx!(tx, write, query_with, execute)?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Check {
    job_id: Uuid,
    part_id: Uuid,
    machine: Uuid,
    print_ms: i64,
    ended_at: DateTime<Utc>,
    abrasive_check_after: DateTime<Utc>,
    abrasive_witness: Json<Witness>,
}

async fn due(pool: &Pool, now: DateTime<Utc>) -> sqlx::Result<Option<Check>> {
    let select = Query::select()
        .columns(
            [
                "job_id",
                "part_id",
                "print_ms",
                "abrasive_witness",
                "abrasive_check_after",
            ]
            .map(|c| (WEAR, c)),
        )
        .column(("jobs", "ended_at"))
        .expr_as(Expr::col(("jobs", "observed_printer_id")), "machine")
        .from(WEAR)
        .join(
            JoinType::InnerJoin,
            "jobs",
            Expr::col(("jobs", "id")).equals((WEAR, "job_id")),
        )
        .and_where(Expr::col("abrasive_check_after").lte(now))
        .order_by("abrasive_check_after", Order::Asc)
        .order_by("job_id", Order::Asc)
        .order_by("part_id", Order::Asc)
        .limit(1)
        .take();
    query_pool!(pool, select, query_as_with, fetch_optional)
}

impl Witness {
    fn abrasive_time(&self, print_ms: i64, rows: Vec<UsageEvidence>) -> Option<i64> {
        let mut answers = HashMap::with_capacity(rows.len());
        for row in rows
            .into_iter()
            .filter(|row| Uuid::from(row.key.source) == self.source)
        {
            let abrasive = row
                .material
                .and_then(|material| material.answer)
                .map(|answer| answer.abrasive);
            if answers.insert(Uuid::from(row.key.fact), abrasive).is_some() {
                return None;
            }
        }
        let mut expected = self
            .facts
            .iter()
            .map(|fact| answers.get(fact).copied().flatten());
        let first = expected.next()??;
        // Mixed materials don't say how much time was abrasive. Unknown must
        // not look like a negative. Only a unanimous, complete answer is usable.
        expected
            .all(|other| other == Some(first))
            .then_some(if first { print_ms } else { 0 })
    }
}

async fn save(
    pool: &Pool,
    check: Check,
    observed: Result<Vec<UsageEvidence>, ReadError>,
    now: DateTime<Utc>,
) -> sqlx::Result<()> {
    let answer = observed
        .ok()
        .map(|rows| check.abrasive_witness.0.abrasive_time(check.print_ms, rows));
    let soon = answer.is_none() || (answer == Some(None) && now - check.ended_at < RECENT);
    let next = now + if soon { RETRY } else { SETTLED_RECHECK };
    let mut update = Query::update();
    update
        .table(WEAR)
        .value("abrasive_check_after", next)
        .and_where(Expr::col("job_id").eq(check.job_id))
        .and_where(Expr::col("part_id").eq(check.part_id))
        .and_where(Expr::col("abrasive_check_after").eq(check.abrasive_check_after));
    if let Some(answer) = answer {
        update.value("abrasive_ms", answer);
    }
    query_pool!(pool, update, query_with, execute)?;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::printers::parts) enum Reconciled {
    Idle,
    Checked,
    Deferred,
}

pub(in crate::printers::parts) async fn reconcile_one(
    pool: &Pool,
    reader: &dyn WearReader,
    grant: &MachinesWearGrant,
    now: DateTime<Utc>,
) -> sqlx::Result<Reconciled> {
    let Some(check) = due(pool, now).await? else {
        return Ok(Reconciled::Idle);
    };
    let observed = tokio::time::timeout(
        Duration::from_secs(5),
        reader.evidence(grant, check.machine.into(), check.job_id.into()),
    )
    .await
    .unwrap_or(Err(ReadError::Unavailable));
    if observed == Err(ReadError::Forbidden) {
        tracing::warn!("Filament refused the Machines abrasive wear grant");
    }
    let outcome = if observed.is_ok() {
        Reconciled::Checked
    } else {
        Reconciled::Deferred
    };
    save(pool, check, observed, now).await?;
    Ok(outcome)
}

/// An optional owner worker. Check new evidence soon, then recheck in bounded
/// batches so explicit corrections can revise old totals without opening the part.
pub(crate) async fn run(pool: &Pool, reader: &dyn WearReader, grant: &MachinesWearGrant) {
    while !pool.is_closed() {
        let mut delay = Duration::from_secs(2);
        for _ in 0..32 {
            match reconcile_one(pool, reader, grant, Utc::now()).await {
                Ok(Reconciled::Checked) => {}
                Ok(Reconciled::Idle) => break,
                Ok(Reconciled::Deferred) => {
                    delay = Duration::from_secs(30);
                    break;
                }
                Err(error) => {
                    tracing::warn!(%error, "abrasive wear reconciliation deferred");
                    break;
                }
            }
        }
        tokio::select! {
            () = pool.close_event() => return,
            () = tokio::time::sleep(delay) => {}
        }
    }
}
