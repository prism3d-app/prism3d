//! Advance the recoverable floor with a bounded, verified prefix.

use std::num::NonZeroU64;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    filament::stock_v1::PlaceId,
    recovery_v1::{RecoveryWindow, Retention},
};
use sea_query::{Expr, ExprTrait, LockType, Order, Query};
use uuid::Uuid;

use super::Feed;
use crate::database::{Transaction, query_tx};

// Limit work under the same stream lock taken by publishers.
const BATCH: u64 = 1024;

impl Feed {
    /// Maintain one dryer under the release's agreed policy. Start aging
    /// only once we have actually observed the committed rows.
    /// # Errors
    /// Roll back on database failure or an unverifiable prefix.
    pub async fn maintain_history(
        &self,
        place: PlaceId,
        policy: RecoveryWindow,
    ) -> sqlx::Result<()> {
        let pool = self
            .pool
            .as_ref()
            .ok_or_else(|| protocol("no completion journal mounted"))?;
        let mut db = pool.begin().await?;
        let scope = Expr::col("place_id").eq(Uuid::from(place));
        let (floor, tail): (i64, i64) = query_tx!(
            &mut db,
            Query::select()
                .columns(["floor", "tail"])
                .from("dryer_completion_streams")
                .and_where(scope.clone())
                .lock(LockType::Update),
            query_as_with,
            fetch_one
        )?;
        let now = Utc::now();
        let rows: Vec<(i64, Option<DateTime<Utc>>)> = query_tx!(
            &mut db,
            Query::select()
                .columns(["position", "first_visible_at"])
                .from("dryer_completions")
                .and_where(scope.clone())
                .and_where(Expr::col("position").gt(floor))
                .order_by("position", Order::Asc)
                .limit(BATCH),
            query_as_with,
            fetch_all
        )?;
        let next = safe_floor(policy, now, floor, tail, &rows)?;
        if let Some((last, _)) = rows.last() {
            query_tx!(
                &mut db,
                Query::update()
                    .table("dryer_completions")
                    .value("first_visible_at", now)
                    .and_where(scope.clone())
                    .and_where(Expr::col("position").lte(*last))
                    .and_where(Expr::col("first_visible_at").is_null()),
                query_with,
                execute
            )?;
        }
        if next > floor {
            prune(&mut db, scope, next).await?;
        }
        db.commit().await
    }
}

async fn prune(db: &mut Transaction<'_>, scope: Expr, next: i64) -> sqlx::Result<()> {
    query_tx!(
        &mut *db,
        Query::delete()
            .from_table("dryer_completions")
            .and_where(scope.clone())
            .and_where(Expr::col("position").lte(next)),
        query_with,
        execute
    )?;
    query_tx!(
        db,
        Query::update()
            .table("dryer_completion_streams")
            .value("floor", next)
            .and_where(scope),
        query_with,
        execute
    )?;
    Ok(())
}

fn safe_floor(
    policy: RecoveryWindow,
    now: DateTime<Utc>,
    floor: i64,
    tail: i64,
    rows: &[(i64, Option<DateTime<Utc>>)],
) -> sqlx::Result<i64> {
    let tail = u64::try_from(tail).map_err(protocol)?;
    let expected = std::cmp::min(
        tail.saturating_sub(u64::try_from(floor).map_err(protocol)?),
        BATCH,
    );
    if u64::try_from(rows.len()) != Ok(expected) {
        return Err(protocol("incomplete drying history"));
    }
    let mut next = floor;
    for &(position, seen) in rows {
        if next.checked_add(1) != Some(position) {
            return Err(protocol("noncontiguous drying history"));
        }
        let id =
            NonZeroU64::try_from(u64::try_from(position).map_err(protocol)?).map_err(protocol)?;
        let Some(seen) = seen else { break };
        if policy.retention(id, seen, tail, now).map_err(protocol)? == Retention::Keep {
            break;
        }
        next = position;
    }
    Ok(next)
}

fn protocol(error: impl std::fmt::Display) -> sqlx::Error {
    sqlx::Error::Protocol(error.to_string())
}
