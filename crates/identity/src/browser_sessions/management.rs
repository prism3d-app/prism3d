//! Management IDs are not browser secrets. Scope even a known ID to the
//! installation, grant and profile that opened the list.

use chrono::{DateTime, Utc};
use prism3d_host_db::{Read, Transaction, query_read, query_tx};
use sea_query::{Condition, Expr, ExprTrait, Order, Query};
use uuid::Uuid;

use super::{RECORD_COLUMNS, Record, TABLE, live_at};
use crate::cookie::Session;

#[derive(sqlx::FromRow)]
pub(crate) struct Entry {
    #[sqlx(flatten)]
    pub record: Record,
    pub created_at: DateTime<Utc>,
}

fn owned(caller: &Session, now: DateTime<Utc>) -> Condition {
    live_at(now)
        .add(Expr::col("installation_id").eq(caller.installation_id))
        .add(Expr::col("profile_id").eq(caller.profile_id))
        .add(Expr::col("access_version").eq(caller.version))
}

/// Resolve an approval's stored reference, not a browser-supplied credential.
/// The pairing transaction must still hold the current grant, method and session.
pub(crate) async fn approving_session(
    db: Read<'_, '_>,
    installation: Uuid,
    id: Uuid,
) -> sqlx::Result<Option<Record>> {
    let select = Query::select()
        .columns(RECORD_COLUMNS)
        .from(TABLE)
        .and_where(Expr::col("installation_id").eq(installation))
        .and_where(Expr::col("id").eq(id))
        .cond_where(live_at(Utc::now()))
        .take();
    query_read!(db, select, query_as_with, fetch_optional)
}

pub(crate) async fn candidates(db: Read<'_, '_>, caller: &Session) -> sqlx::Result<Vec<Entry>> {
    let select = Query::select()
        .columns(RECORD_COLUMNS)
        .column("created_at")
        .from(TABLE)
        .cond_where(owned(caller, Utc::now()))
        .and_where_option((!caller.personal()).then(|| Expr::col("id").eq(caller.id)))
        .order_by("created_at", Order::Desc)
        .order_by("id", Order::Asc)
        .take();
    query_read!(db, select, query_as_with, fetch_all)
}

/// The caller rolls back on any mismatch, including a logout after review.
pub(crate) async fn revoke_others(
    tx: &mut Transaction<'_>,
    caller: &Session,
    ids: &[Uuid],
) -> sqlx::Result<bool> {
    let now = Utc::now();
    let update = Query::update()
        .table(TABLE)
        .value("revoked_at", now)
        .cond_where(owned(caller, now))
        .and_where(Expr::col("id").ne(caller.id))
        .and_where(Expr::col("id").is_in(ids.iter().copied()))
        .take();
    let changed = query_tx!(tx, update, query_with, execute)?.rows_affected();
    Ok(usize::try_from(changed) == Ok(ids.len()))
}
