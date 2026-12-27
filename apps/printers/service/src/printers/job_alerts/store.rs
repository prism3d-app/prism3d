//! Policy edits order against enqueue on the policy row, and against
//! dispatch on the pending row. No Machines lock crosses a Host call.

use sea_query::{Expr, ExprTrait, LockType, Order, Query, SelectStatement};
use uuid::Uuid;

use super::{Policy, render};
use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};

const POLICY: &str = "job_alert_policy";
const OUTBOX: &str = "job_alert_outbox";

fn policy() -> SelectStatement {
    Query::select()
        .columns(["revision", "destinations", "started", "failed", "finished"])
        .from(POLICY)
        .take()
}

pub(super) async fn read(pool: &Pool) -> sqlx::Result<Policy> {
    query_pool!(pool, policy(), query_as_with, fetch_one)
}

pub(super) async fn save(
    tx: &mut Transaction<'_>,
    mut input: Policy,
) -> sqlx::Result<Option<Policy>> {
    let revision = Uuid::new_v4();
    let update = Query::update()
        .table(POLICY)
        .value("revision", revision)
        .value("destinations", crate::postgres::json(&input.destinations)?)
        .value("started", input.started.as_deref())
        .value("failed", input.failed.as_deref())
        .value("finished", input.finished.as_deref())
        .and_where(Expr::col("revision").eq(input.revision))
        .take();
    if query_tx!(&mut *tx, update, query_with, execute)?.rows_affected() == 0 {
        return Ok(None);
    }
    // New settings apply only to future events. Withdraw outstanding
    // permission; already dispatched rows still need reconciliation.
    let cancel = Query::delete()
        .from_table(OUTBOX)
        .and_where(Expr::col("claimed").eq(false))
        .take();
    query_tx!(tx, cancel, query_with, execute)?;
    input.revision = revision;
    Ok(Some(input))
}

pub(in crate::printers) async fn enqueue(
    tx: &mut Transaction<'_>,
    event: Uuid,
    job: Uuid,
    kind: &str,
) -> sqlx::Result<()> {
    let mut select = policy();
    lock(&mut select, tx.engine(), LockType::Share);
    let saved: Policy = query_tx!(&mut *tx, select, query_as_with, fetch_one)?;
    let pattern = match kind {
        "started" => &saved.started,
        "failed" => &saved.failed,
        "finished" => &saved.finished,
        _ => return Ok(()),
    };
    let Some(pattern) = pattern
        .as_deref()
        .filter(|_| !saved.destinations.is_empty() && saved.valid())
    else {
        return Ok(());
    };
    let name = Query::select()
        .column("printer_name")
        .from("jobs")
        .and_where(Expr::col("id").eq(job))
        .take();
    let printer: Option<String> = query_tx!(&mut *tx, name, query_scalar_with, fetch_one)?;
    let message = render(pattern, printer.as_deref().unwrap_or_default());
    let mut insert = Query::insert();
    insert.into_table(OUTBOX).columns([
        "event_id",
        "destination_id",
        "revision",
        "message",
        "queued_at",
        "terminal",
    ]);
    for target in saved.destinations {
        insert
            .values([
                Expr::val(event),
                Expr::val(target.id),
                Expr::val(target.revision),
                Expr::val(&message),
                tx.now(),
                Expr::val(kind != "started"),
            ])
            .expect("one value per alert column");
    }
    query_tx!(tx, insert, query_with, execute).map(drop)
}

#[derive(sqlx::FromRow)]
pub(super) struct Pending {
    pub event_id: Uuid,
    pub destination_id: Uuid,
    pub revision: Uuid,
    pub message: String,
    pub claimed: bool,
}

/// Fan out one transition together. Break timestamp ties in favor of starts.
pub(super) async fn next(pool: &Pool) -> sqlx::Result<Vec<Pending>> {
    let first = Query::select()
        .column("event_id")
        .from(OUTBOX)
        .order_by("queued_at", Order::Asc)
        .order_by("terminal", Order::Asc)
        .order_by("event_id", Order::Asc)
        .limit(1)
        .take();
    let rows = Query::select()
        .columns([
            "event_id",
            "destination_id",
            "revision",
            "message",
            "claimed",
        ])
        .from(OUTBOX)
        .and_where(Expr::col("event_id").in_subquery(first))
        .take();
    query_pool!(pool, rows, query_as_with, fetch_all)
}

impl Pending {
    fn identity(&self) -> Expr {
        Expr::col("event_id")
            .eq(self.event_id)
            .and(Expr::col("destination_id").eq(self.destination_id))
    }

    pub(super) async fn claim(&self, pool: &Pool) -> sqlx::Result<bool> {
        let claim = Query::update()
            .table(OUTBOX)
            .value("claimed", true)
            .and_where(self.identity())
            .and_where(Expr::col("claimed").eq(false))
            .take();
        Ok(query_pool!(pool, claim, query_with, execute)?.rows_affected() == 1)
    }

    pub(super) async fn retire(&self, pool: &Pool) -> sqlx::Result<()> {
        let remove = Query::delete()
            .from_table(OUTBOX)
            .and_where(self.identity())
            .take();
        query_pool!(pool, remove, query_with, execute).map(drop)
    }
}
