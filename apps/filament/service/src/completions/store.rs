use std::num::NonZeroU64;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::Place,
    filament::completions_v1::{Completion, Cursor, Error, VERSION},
};
use sea_query::{Expr, ExprTrait, JoinType, LockType, Query};
use uuid::Uuid;

use super::Scope;
use crate::database::{Pool, Transaction, query_tx};

fn unavailable(error: sqlx::Error) -> Error {
    tracing::warn!(code = ?error.as_database_error().and_then(sqlx::error::DatabaseError::code),
        "cannot verify drying completion history");
    Error::Unavailable
}

struct Bounds {
    floor: u64,
    tail: Cursor,
}

impl Bounds {
    // A saved checkpoint must precede the admitted tail, which in turn
    // must still be a prefix of the same owner's committed history.
    fn verify(&self, admitted: Cursor, after: Cursor) -> Result<(), Error> {
        let prefix = |cursor: Cursor, tail: Cursor| {
            (cursor.source, cursor.generation) == (tail.source, tail.generation)
                && cursor.position <= tail.position
        };
        if !prefix(after, admitted) || !prefix(admitted, self.tail) {
            return Err(Error::Divergent);
        }
        if after.position < self.floor {
            return Err(Error::Expired);
        }
        Ok(())
    }
}

#[derive(sqlx::FromRow)]
struct Stream {
    source: Option<Uuid>,
    generation: Option<Uuid>,
    floor: Option<i64>,
    tail: Option<i64>,
}

// Take short SQL locks as well as the process fence: a deletion whose
// caller was cancelled may already have dispatched its commit.
async fn bounds(db: &mut Transaction<'_>, scope: Scope) -> Result<Bounds, Error> {
    let row: Option<Stream> = query_tx!(
        db,
        Query::select()
            .columns(["source", "generation", "floor", "tail"])
            .from("places")
            .join(
                JoinType::LeftJoin,
                "dryer_completion_streams",
                Expr::col("place_id").equals(("places", "id"))
            )
            .join(
                JoinType::LeftJoin,
                "filament_inventory_history",
                Expr::val(true)
            )
            .and_where(Expr::col(("places", "id")).eq(scope.place.0))
            .and_where(Expr::col("kind").eq("dryer"))
            .lock_with_tables(LockType::KeyShare, ["places"]),
        query_as_with,
        fetch_optional
    )
    .map_err(unavailable)?;
    let row = row.ok_or(Error::Missing)?;
    let source = row.source.ok_or(Error::Gap)?;
    let generation = row.generation.ok_or(Error::Gap)?;
    if source.is_nil() || generation.is_nil() {
        return Err(Error::Divergent);
    }
    let stream = Uuid::new_v5(&source, scope.place.0.as_bytes());
    let rule = Uuid::new_v5(&stream, scope.rule.0.as_bytes());
    Ok(Bounds {
        floor: u64::try_from(row.floor.ok_or(Error::Gap)?).or(Err(Error::Gap))?,
        tail: Cursor {
            source: Uuid::new_v5(&rule, scope.revision.0.as_bytes()).into(),
            generation: generation.into(),
            position: u64::try_from(row.tail.ok_or(Error::Gap)?).or(Err(Error::Gap))?,
        },
    })
}

pub(super) async fn tail(pool: &Pool, scope: Scope) -> Result<Cursor, Error> {
    let mut db = pool.begin().await.map_err(unavailable)?;
    let bounds = bounds(&mut db, scope).await?;
    db.commit().await.map_err(unavailable)?;
    Ok(bounds.tail)
}

pub(super) async fn next(
    pool: &Pool,
    scope: Scope,
    tail: Cursor,
    after: Cursor,
) -> Result<Option<Completion>, Error> {
    let mut db = pool.begin().await.map_err(unavailable)?;
    bounds(&mut db, scope).await?.verify(tail, after)?;
    let result = if after.position == tail.position {
        None
    } else {
        // Strictly below the verified i64 tail.
        match completion(&mut db, scope.place, after.position + 1).await {
            Ok(event) => Some(event),
            Err(Error::Gap) => {
                // PostgreSQL READ COMMITTED can observe pruning between
                // statements. Classify a newly expired cursor before
                // declaring the retained evidence incomplete.
                bounds(&mut db, scope).await?.verify(tail, after)?;
                return Err(Error::Gap);
            }
            Err(error) => return Err(error),
        }
    };
    db.commit().await.map_err(unavailable)?;
    Ok(result)
}

async fn completion(
    db: &mut Transaction<'_>,
    place: Place,
    position: u64,
) -> Result<Completion, Error> {
    // Keep the original payload even after correction. A discarded session
    // can no longer support a completion; never skip its position.
    let row: Option<(i32, Uuid, i64, DateTime<Utc>)> = query_tx!(
        db,
        Query::select()
            .columns(["version", "session_id", "revision", "ended_at"].map(|c| ("c", c)))
            .from_as("dryer_completions", "c")
            .join_as(
                JoinType::InnerJoin,
                "dryer_sessions",
                "d",
                Expr::col(("c", "session_id"))
                    .equals(("d", "id"))
                    .and(Expr::col(("c", "place_id")).equals(("d", "place_id")))
            )
            .and_where(Expr::col(("d", "ended_at")).is_not_null())
            .and_where(Expr::col(("c", "place_id")).eq(place.0))
            .and_where(
                Expr::col(("c", "position")).eq(i64::try_from(position).or(Err(Error::Gap))?)
            )
            .lock_with_tables(LockType::KeyShare, ["d"]),
        query_as_with,
        fetch_optional
    )
    .map_err(unavailable)?;
    let (version, session, revision, ended_at) = row.ok_or(Error::Gap)?;
    if version != i32::from(VERSION) || session.is_nil() {
        return Err(Error::Gap);
    }
    Ok(Completion {
        session: session.into(),
        revision: NonZeroU64::new(u64::try_from(revision).or(Err(Error::Gap))?)
            .ok_or(Error::Gap)?,
        ended_at,
        position: NonZeroU64::new(position).ok_or(Error::Gap)?,
    })
}
