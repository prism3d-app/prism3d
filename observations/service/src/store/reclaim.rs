//! Reclaim only graph-only receipts whose entire retry domain is closed.
//! Neither an expiry notice nor a recorder window is a retirement fence.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{Capability, Resource, WriteError};
use sea_query::{DeleteStatement, Expr, ExprTrait, Order, Query, Returning};
use uuid::Uuid;

use super::{
    Mode, RETENTION, SAMPLES, SERIES, Store, Transaction, read, retention, series_row, series_rows,
    write::{self, Error},
};
use crate::{GraphExpiry, PrinterRelease};

// Bound work under the source lock independently of history length. Refuse
// oversized inventories rather than proving only a prefix of the consumers.
const BATCH: u64 = 512;
const MAX_BINDINGS: usize = 64;

#[derive(sqlx::FromRow)]
struct Consumer {
    resource_kind: String,
    resource_id: Uuid,
    revision: Uuid,
    registered: bool,
    keep_seconds: Option<i64>,
    keep_nanos: Option<i32>,
}

impl Consumer {
    fn expired(&self, before: DateTime<Utc>) -> Result<bool, sqlx::Error> {
        Ok(
            match retention::expiry(self.keep_seconds, self.keep_nanos)? {
                GraphExpiry::Clear => true,
                GraphExpiry::Before(at) => at >= before,
            },
        )
    }
}

struct Inventory {
    machine: Uuid,
    revisions: HashSet<Uuid>,
}

fn inventory(decision: PrinterRelease<'_>) -> Result<Inventory, WriteError> {
    let series = decision.series;
    let consumers = decision.all_consumers;
    let Some(first) = consumers.first() else {
        return Err(WriteError::Forbidden);
    };
    let Resource::Machine(machine) = first.resource else {
        return Err(WriteError::Forbidden);
    };
    if !matches!(
        series.capability,
        Capability::Temperature | Capability::FanSpeed
    ) || consumers.len() > MAX_BINDINGS
    {
        return Err(WriteError::Forbidden);
    }
    let mut revisions = HashSet::new();
    for binding in consumers {
        if binding.resource != first.resource
            || binding.series != series
            || !revisions.insert(Uuid::from(binding.revision))
        {
            return Err(WriteError::Forbidden);
        }
    }
    Ok(Inventory {
        machine: machine.into(),
        revisions,
    })
}

async fn verify(
    tx: &mut Transaction,
    decision: PrinterRelease<'_>,
    mut expected: Inventory,
) -> Result<(), Error> {
    // Registration is append-only for this inventory. Check all rows,
    // including unregistered expiries, under the generation lock.
    let query = series_rows(RETENTION, decision.series)
        .columns([
            "resource_kind",
            "resource_id",
            "revision",
            "registered",
            "keep_seconds",
            "keep_nanos",
        ])
        .limit(u64::try_from(expected.revisions.len()).expect("bounded inventory") + 1)
        .take();
    let rows: Vec<Consumer> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_all)
    });
    for row in rows {
        if !row.registered
            || row.resource_kind != "machine"
            || row.resource_id != expected.machine
            || !expected.revisions.remove(&row.revision)
            || !row.expired(decision.before)?
        {
            return Err(WriteError::Forbidden.into());
        }
    }
    if !expected.revisions.is_empty() {
        return Err(WriteError::Forbidden.into());
    }
    Ok(())
}

fn sweep(id: Uuid, before: DateTime<Utc>) -> DeleteStatement {
    let batch = Query::select()
        .column("position")
        .from(SAMPLES)
        .and_where(Expr::col("series_id").eq(id))
        // Literal predicate matches the partial index on both engines,
        // including PostgreSQL's generic prepared plans.
        .and_where(Expr::cust("graph and not detector and not archive"))
        .and_where(
            Expr::tuple([Expr::col("observed_seconds"), Expr::col("nanos")]).lt(read::at(before)),
        )
        .order_by("observed_seconds", Order::Asc)
        .order_by("nanos", Order::Asc)
        .order_by("position", Order::Asc)
        .limit(BATCH)
        .take();
    Query::delete()
        .from_table(SAMPLES)
        .and_where(Expr::col("series_id").eq(id))
        .and_where(Expr::col("position").in_subquery(batch))
        .returning(Returning::new().columns(["position", "observed_seconds", "nanos"]))
        .take()
}

#[derive(sqlx::FromRow)]
struct SeriesState {
    id: Uuid,
    tail: i64,
    released_seconds: Option<i64>,
    released_nanos: Option<i32>,
}

impl SeriesState {
    async fn reclaim(&self, tx: &mut Transaction, before: DateTime<Utc>) -> Result<u64, Error> {
        let deleted: Vec<(i64, i64, i32)> = with_backend!(&mut *tx, |conn, builder| {
            fetch!(*conn, builder, sweep(self.id, before), fetch_all)
        });
        if deleted.is_empty() {
            return Ok(0);
        }
        for &(position, seconds, nanos) in &deleted {
            if position > self.tail || retention::cutoff(seconds, nanos)? >= before {
                return Err(WriteError::Unavailable.into());
            }
        }
        let floor = match (self.released_seconds, self.released_nanos) {
            (None, None) => before,
            (Some(s), Some(n)) => std::cmp::max(before, retention::cutoff(s, n)?),
            _ => return Err(WriteError::Unavailable.into()),
        };
        let count = i64::try_from(deleted.len()).expect("bounded sweep");
        let update = Query::update()
            .table(SERIES)
            .value("reclaimed", Expr::col("reclaimed").add(count))
            .value("released_seconds", floor.timestamp())
            .value("released_nanos", i64::from(floor.timestamp_subsec_nanos()))
            .and_where(Expr::col("id").eq(self.id))
            .take();
        let changed = with_backend!(tx, |conn, builder| { execute!(*conn, builder, update) });
        if changed != 1 {
            return Err(WriteError::Unavailable.into());
        }
        Ok(count.unsigned_abs())
    }
}

// Machines may retire a mapping that never reached activation, even after
// another revision has started. Only acknowledge an explicitly closed,
// unregistered binding without a journal. This authorizes no deletion.
async fn never_activated(
    tx: &mut Transaction,
    decision: PrinterRelease<'_>,
    state: Option<&SeriesState>,
) -> Result<u64, Error> {
    if let (None, [binding]) = (state, decision.all_consumers)
        && retention::closed_without_registration(tx, *binding).await?
    {
        return Ok(0);
    }
    Err(WriteError::StaleSource.into())
}

impl Store {
    pub(crate) async fn reclaim_printer(&self, decision: PrinterRelease<'_>) -> Result<u64, Error> {
        let expected = inventory(decision)?;
        let mut tx = self.begin(Mode::Write).await?;
        let generation = write::lock_generation(&mut tx, decision.series).await?;
        let query = series_row(decision.series)
            .columns(["id", "tail", "released_seconds", "released_nanos"])
            .take();
        let state: Option<SeriesState> = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_optional)
        });
        let Some(source) = generation else {
            return never_activated(&mut tx, decision, state.as_ref()).await;
        };
        if source.active || !source.tracks_bindings {
            return Err(WriteError::StaleSource.into());
        }
        // All-off policy or interrupted registration may leave no journal.
        // This is strictly a no-op: never publish a floor without proof.
        let removed = match state {
            Some(state) => {
                verify(&mut tx, decision, expected).await?;
                state.reclaim(&mut tx, decision.before).await?
            }
            None => 0,
        };
        tx.commit().await?;
        Ok(removed)
    }
}
