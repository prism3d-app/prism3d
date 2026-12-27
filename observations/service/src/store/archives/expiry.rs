//! The owner unlink is the expiry boundary. Storage release may finish
//! later, including on a new process with a fresh grant.

use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Order, Query};
use uuid::Uuid;

use super::{ARCHIVES, ArchiveError, Mode, Published, Store, find};
use crate::store::read;

impl Store {
    // Prefer new due links so that a failed release cannot keep other
    // archives readable. Each lookup uses the same partial index.
    pub(crate) async fn next_expiry(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Option<Uuid>, ArchiveError> {
        let mut tx = self.begin(Mode::Read).await?;
        for expired in [false, true] {
            let mut query = Query::select();
            query
                .column("id")
                .from(ARCHIVES)
                .and_where(Expr::col("objects").is_not_null())
                .and_where(Expr::col("release_confirmed").eq(false))
                .and_where(Expr::col("expired").eq(expired))
                .order_by("expires_seconds", Order::Asc)
                .order_by("expires_nanos", Order::Asc)
                .order_by("id", Order::Asc)
                .limit(1);
            if !expired {
                let due = Expr::tuple([Expr::col("expires_seconds"), Expr::col("expires_nanos")]);
                query.and_where(due.lte(read::at(now)));
            }
            let row: Option<(Uuid,)> = with_backend!(&mut tx, |conn, builder| {
                fetch!(*conn, builder, query, fetch_optional)
            });
            if let Some((id,)) = row {
                tx.commit().await?;
                return Ok(Some(id));
            }
        }
        tx.commit().await?;
        Ok(None)
    }

    pub(crate) async fn unlink_archive(
        &self,
        id: Uuid,
        cutoff: Option<DateTime<Utc>>,
    ) -> Result<Option<Published>, ArchiveError> {
        let unlink = Query::update()
            .table(ARCHIVES)
            .value("expired", true)
            .and_where(Expr::col("id").eq(id))
            .and_where(Expr::col("expired").eq(false))
            .and_where(Expr::col("objects").is_not_null())
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        let changed = with_backend!(&mut tx, |conn, builder| {
            execute!(*conn, builder, unlink)
        });
        let saved = find(&mut tx, id).await?;
        // A finalizer may have committed after a zero-row UPDATE on Postgres.
        if !saved.expired {
            return Err(ArchiveError::Pending);
        }
        let published = saved.publication()?;
        // The index selects candidates, never authority to release. Validate
        // the immutable plan in this transaction before committing a new unlink.
        if changed != 0
            && let Some(now) = cutoff
            && published.plan.expires_at.is_none_or(|at| at > now)
        {
            return Err(ArchiveError::Conflict);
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
