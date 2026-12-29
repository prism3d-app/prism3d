//! Statements shared by both Host engines. The attempt insert is the only
//! permission to send. No transaction waits on a notification provider.

use prism3d_host_db::{Pool, Transaction, query_pool, query_tx};
use sea_query::{Expr, ExprTrait, Func, LockType, OnConflict, Order, Query};
use uuid::Uuid;

use super::{Attempt, Destination, Error, Receipt, Scope, SettingsKey, ntfy::Ntfy};

const DESTINATIONS: &str = "notification_destinations";
const RECEIPTS: &str = "notification_receipts";
const LEDGER: &str = "notification_ledger";
// Never retire identities to free space. Existing rows and the global
// counter continue to count, even for a legacy caller above its allocation.
const TEXT_CALLER_LIMIT: i64 = 16_384;
const AUTOMATIONS_LIMIT: i64 = 4_096;
const RECEIPT_LIMIT: i64 = 2 * TEXT_CALLER_LIMIT + AUTOMATIONS_LIMIT;
const IDENTITY: [&str; 3] = ["caller", "action_id", "destination_id"];

impl Scope {
    const fn receipt_limit(self) -> i64 {
        match self {
            Self::Text(_) => TEXT_CALLER_LIMIT,
            Self::Automations => AUTOMATIONS_LIMIT,
        }
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Summary {
    pub id: Uuid,
    pub revision: Uuid,
    pub name: String,
    pub enabled: bool,
    pub source_revision: Option<Uuid>,
}

#[derive(sqlx::FromRow)]
pub(super) struct Target {
    pub sealed_ntfy: Option<Vec<u8>>,
    pub source_revision: Option<Uuid>,
    pub notify_service: Option<String>,
}

pub(super) async fn list(tx: &mut Transaction<'_>) -> sqlx::Result<Vec<Summary>> {
    let select = Query::select()
        .columns(["id", "revision", "name", "enabled", "source_revision"])
        .from(DESTINATIONS)
        .order_by("name", Order::Asc)
        .order_by("id", Order::Asc)
        .take();
    query_tx!(tx, select, query_as_with, fetch_all)
}

pub(super) async fn enabled(pool: &Pool) -> sqlx::Result<Vec<(Uuid, Uuid)>> {
    let select = Query::select()
        .columns(["id", "revision"])
        .from(DESTINATIONS)
        .and_where(Expr::col("enabled").eq(true))
        .order_by("id", Order::Asc)
        .take();
    query_pool!(pool, select, query_as_with, fetch_all)
}

pub(super) async fn enabled_ntfy(pool: &Pool) -> sqlx::Result<Vec<(Uuid, Uuid, Vec<u8>)>> {
    let select = Query::select()
        .columns(["id", "revision", "sealed_ntfy"])
        .from(DESTINATIONS)
        .and_where(Expr::col("enabled"))
        .and_where(Expr::col("sealed_ntfy").is_not_null())
        .take();
    query_pool!(pool, select, query_as_with, fetch_all)
}

pub(super) async fn add(
    tx: &mut Transaction<'_>,
    id: Uuid,
    name: &str,
    enabled: bool,
    target: Target,
) -> sqlx::Result<()> {
    let insert = Query::insert()
        .into_table(DESTINATIONS)
        .columns([
            "id",
            "revision",
            "name",
            "enabled",
            "sealed_ntfy",
            "source_revision",
            "notify_service",
        ])
        .values([
            Expr::val(id),
            Expr::val(Uuid::new_v4()),
            Expr::val(name),
            Expr::val(enabled),
            Expr::val(target.sealed_ntfy),
            Expr::val(target.source_revision),
            Expr::val(target.notify_service),
        ])
        .expect("each destination column has a value")
        .take();
    query_tx!(tx, insert, query_with, execute).map(drop)
}

pub(super) async fn change(
    tx: &mut Transaction<'_>,
    id: Uuid,
    revision: Uuid,
    enabled: Option<bool>,
) -> sqlx::Result<bool> {
    let exact = Expr::col("id")
        .eq(id)
        .and(Expr::col("revision").eq(revision));
    let result = if let Some(enabled) = enabled {
        let update = Query::update()
            .table(DESTINATIONS)
            .value("revision", Uuid::new_v4())
            .value("enabled", enabled)
            .and_where(exact)
            .take();
        query_tx!(tx, update, query_with, execute)?
    } else {
        let delete = Query::delete()
            .from_table(DESTINATIONS)
            .and_where(exact)
            .take();
        query_tx!(tx, delete, query_with, execute)?
    };
    Ok(result.rows_affected() == 1)
}

pub(super) async fn target(
    tx: &mut Transaction<'_>,
    destination: Destination,
) -> Result<Target, Error> {
    let select = Query::select()
        .columns([
            "enabled",
            "sealed_ntfy",
            "source_revision",
            "notify_service",
        ])
        .from(DESTINATIONS)
        .and_where(Expr::col("id").eq(Uuid::from(destination.id)))
        .and_where(Expr::col("revision").eq(Uuid::from(destination.revision)))
        .lock(LockType::Share)
        .take();
    #[derive(sqlx::FromRow)]
    struct Selection {
        enabled: bool,
        #[sqlx(flatten)]
        target: Target,
    }
    let selected: Option<Selection> =
        query_tx!(tx, select, query_as_with, fetch_optional).map_err(super::unavailable)?;
    let selected = selected.ok_or(Error::Changed)?;
    selected
        .enabled
        .then_some(selected.target)
        .ok_or(Error::Disabled)
}

/// The key-check row is already locked. On explicit adoption remove only
/// unreadable destinations; HA and historical receipts do not use this key.
pub(super) async fn approve_key_change(
    tx: &mut Transaction<'_>,
    key: &SettingsKey,
    replace: bool,
) -> sqlx::Result<bool> {
    let select = Query::select()
        .columns(["id", "sealed_ntfy"])
        .from(DESTINATIONS)
        .and_where(Expr::col("sealed_ntfy").is_not_null())
        .lock(LockType::Update)
        .take();
    let saved: Vec<(Uuid, Vec<u8>)> = query_tx!(&mut *tx, select, query_as_with, fetch_all)?;
    for (id, sealed) in saved {
        if !replace {
            return Ok(false);
        }
        if Ntfy::open(id, key, &sealed).is_none() {
            let delete = Query::delete()
                .from_table(DESTINATIONS)
                .and_where(Expr::col("id").eq(id))
                .take();
            query_tx!(&mut *tx, delete, query_with, execute)?;
        }
    }
    Ok(true)
}

/// Only the insert winner pays for a slot. The short writer reservation on
/// SQLite and the row lock on PostgreSQL serialize competing last-slot claims.
async fn reserve_receipt(tx: &mut Transaction<'_>, caller: Scope) -> Result<(), Error> {
    let read = Query::select()
        .column("claimed")
        .from(LEDGER)
        .lock(LockType::Update)
        .take();
    let claimed: i64 =
        query_tx!(&mut *tx, read, query_scalar_with, fetch_one).map_err(super::unavailable)?;
    if claimed >= RECEIPT_LIMIT {
        return Err(Error::LedgerFull);
    }
    let caller_limit = caller.receipt_limit();
    if claimed >= caller_limit {
        // The provisional insert is visible here. Read only after locking
        // the shared ledger, so concurrent last-slot claims serialize.
        let query = Query::select()
            .expr(Func::count(Expr::col("action_id")))
            .from(RECEIPTS)
            .and_where(Expr::col("caller").eq(caller.name()))
            .take();
        let used: i64 =
            query_tx!(&mut *tx, query, query_scalar_with, fetch_one).map_err(super::unavailable)?;
        if used > caller_limit {
            return Err(Error::LedgerFull);
        }
    }
    let update = Query::update()
        .table(LEDGER)
        .value("claimed", claimed + 1)
        .take();
    query_tx!(tx, update, query_with, execute).map_err(super::unavailable)?;
    Ok(())
}

impl Attempt {
    fn matching(self) -> Expr {
        Expr::col("caller")
            .eq(self.caller.name())
            .and(Expr::col("action_id").eq(Uuid::from(self.action)))
            .and(Expr::col("destination_id").eq(Uuid::from(self.destination.id)))
    }

    pub(super) async fn receipt(self, pool: &Pool) -> Result<Option<Receipt>, Error> {
        let query = Query::select()
            .columns(["revision", "outcome"])
            .from(RECEIPTS)
            .and_where(self.matching())
            .take();
        let row: Option<(Uuid, String)> =
            query_pool!(pool, query, query_as_with, fetch_optional).map_err(super::unavailable)?;
        let Some((revision, outcome)) = row else {
            return Ok(None);
        };
        if revision != Uuid::from(self.destination.revision) {
            return Err(Error::Changed);
        }
        match outcome.as_str() {
            "delivered" => Ok(Some(Receipt::Delivered)),
            "failed" => Ok(Some(Receipt::Failed)),
            "uncertain" => Ok(Some(Receipt::Uncertain)),
            _ => Err(Error::Unavailable),
        }
    }

    pub(super) async fn claim(self, tx: &mut Transaction<'_>) -> Result<bool, Error> {
        let insert = Query::insert()
            .into_table(RECEIPTS)
            .columns([
                "caller",
                "action_id",
                "destination_id",
                "revision",
                "outcome",
            ])
            .values([
                Expr::val(self.caller.name()),
                Expr::val(Uuid::from(self.action)),
                Expr::val(Uuid::from(self.destination.id)),
                Expr::val(Uuid::from(self.destination.revision)),
                Expr::val("uncertain"),
            ])
            .expect("each receipt column has a value")
            .on_conflict(OnConflict::columns(IDENTITY).do_nothing().to_owned())
            .take();
        let inserted = query_tx!(&mut *tx, insert, query_with, execute)
            .map_err(super::unavailable)?
            .rows_affected()
            == 1;
        if inserted {
            reserve_receipt(tx, self.caller).await?;
        }
        Ok(inserted)
    }

    pub(super) async fn finish(self, pool: &Pool, result: Receipt) -> Receipt {
        let outcome = match result {
            Receipt::Delivered => "delivered",
            Receipt::Failed => "failed",
            Receipt::Uncertain => return result,
        };
        let update = Query::update()
            .table(RECEIPTS)
            .value("outcome", outcome)
            .and_where(self.matching())
            .and_where(Expr::col("revision").eq(Uuid::from(self.destination.revision)))
            .and_where(Expr::col("outcome").eq("uncertain"))
            .take();
        match query_pool!(pool, update, query_with, execute) {
            Ok(rows) if rows.rows_affected() == 1 => result,
            _ => Receipt::Uncertain,
        }
    }
}
