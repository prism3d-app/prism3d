//! The owner unlink is the expiry boundary. Storage release may finish
//! later, including on a new process with a fresh grant.

use sea_query::{Expr, ExprTrait, Order, Query, SelectStatement};
use uuid::Uuid;

use super::{ARCHIVES, ArchiveError, Mode, Published, Store, find};
use crate::{
    archive::Expiry,
    store::{Transaction, read},
};

fn outstanding(expired: bool) -> SelectStatement {
    Query::select()
        .from(ARCHIVES)
        .and_where(Expr::col("objects").is_not_null())
        .and_where(Expr::col("release_confirmed").eq(false))
        .and_where(Expr::col("expired").eq(expired))
        .take()
}

// Move this obligation behind the other outstanding releases before I/O.
// A lost reply, cancellation or restart must not reset the retry order.
// Concurrent turns may tie; the archive ID breaks ties, not wall time.
async fn rotate(tx: &mut Transaction, id: Uuid) -> Result<(), ArchiveError> {
    let tail = outstanding(true)
        .expr(Expr::col("release_turn").max().if_null(0_i64))
        .take();
    let (last,): (i64,) = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, tail, fetch_one)
    });
    let turn = last.checked_add(1).ok_or(ArchiveError::Invalid)?;
    let advance = Query::update()
        .table(ARCHIVES)
        .value("release_turn", turn)
        .and_where(Expr::col("id").eq(id))
        .and_where(Expr::col("release_confirmed").eq(false))
        .take();
    with_backend!(tx, |conn, builder| { execute!(*conn, builder, advance) });
    Ok(())
}

impl Store {
    pub(crate) async fn next_expiry(
        &self,
        work: Expiry,
        busy: Vec<Uuid>,
    ) -> Result<Option<Uuid>, ArchiveError> {
        let mut query = match work {
            Expiry::Explicit(id) => return Ok(Some(id)),
            Expiry::Due(now) => {
                let due = Expr::tuple([Expr::col("expires_seconds"), Expr::col("expires_nanos")]);
                outstanding(false)
                    .and_where(due.lte(read::at(now)))
                    .order_by("expires_seconds", Order::Asc)
                    .order_by("expires_nanos", Order::Asc)
                    .take()
            }
            Expiry::Retry => outstanding(true)
                .order_by("release_turn", Order::Asc)
                .take(),
        };
        if !busy.is_empty() {
            query.and_where(Expr::col("id").is_not_in(busy));
        }
        query.column("id").order_by("id", Order::Asc).limit(1);
        let mut tx = self.begin(Mode::Read).await?;
        let row: Option<(Uuid,)> = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_optional)
        });
        tx.commit().await?;
        Ok(row.map(|(id,)| id))
    }

    pub(crate) async fn unlink_archive(
        &self,
        id: Uuid,
        work: Expiry,
    ) -> Result<Option<Published>, ArchiveError> {
        let mut tx = self.begin(Mode::Write).await?;
        let changed = match work {
            Expiry::Retry => 0,
            Expiry::Explicit(_) | Expiry::Due(_) => {
                let unlink = Query::update()
                    .table(ARCHIVES)
                    .value("expired", true)
                    .and_where(Expr::col("id").eq(id))
                    .and_where(Expr::col("expired").eq(false))
                    .and_where(Expr::col("objects").is_not_null())
                    .take();
                with_backend!(&mut tx, |conn, builder| {
                    execute!(*conn, builder, unlink)
                })
            }
        };
        let saved = find(&mut tx, id).await?;
        // A finalizer may have committed after a zero-row UPDATE on Postgres.
        if !saved.expired {
            return Err(ArchiveError::Pending);
        }
        let published = saved.publication()?;
        // The index selects candidates, never authority to release. Validate
        // the immutable plan in this transaction before committing a new unlink.
        if changed != 0
            && let Expiry::Due(now) = work
            && published.plan.expires_at.is_none_or(|at| at > now)
        {
            return Err(ArchiveError::Conflict);
        }
        if !saved.release_confirmed {
            rotate(&mut tx, id).await?;
        }
        tx.commit().await?;
        Ok((!saved.release_confirmed).then_some(published))
    }

    pub(crate) async fn confirm_release(&self, id: Uuid) -> Result<(), ArchiveError> {
        let confirm = Query::update()
            .table(ARCHIVES)
            .value("release_confirmed", true)
            .and_where(Expr::col("id").eq(id))
            .and_where(Expr::col("expired").eq(true))
            .and_where(Expr::col("objects").is_not_null())
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        let changed = with_backend!(&mut tx, |conn, builder| {
            execute!(*conn, builder, confirm)
        });
        if changed != 1 {
            return Err(ArchiveError::Conflict);
        }
        tx.commit().await?;
        Ok(())
    }
}
