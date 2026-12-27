//! Expire a graph independently of the shared observation and replay journal.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{BindingScope, Resource};
use sea_query::{Expr, ExprTrait, InsertStatement, OnConflict, Query, UnionType};
use uuid::Uuid;

use super::{
    Failure, Mode, RETENTION, Store, Transaction, capability, policy, series_row,
    write::{self, Error},
};
use crate::{GraphBinding, GraphExpiry, GraphPolicy, capture::retention::configured};

fn key(binding: GraphBinding) -> [(&'static str, Expr); 8] {
    let (kind, id) = match binding.resource {
        Resource::Machine(id) => ("machine", Uuid::from(id)),
        Resource::Place(id) => ("place", Uuid::from(id)),
    };
    let series = binding.series;
    [
        ("resource_kind", Expr::val(kind)),
        ("resource_id", Expr::val(id)),
        ("revision", Expr::val(Uuid::from(binding.revision))),
        ("source", Expr::val(Uuid::from(series.source))),
        ("generation", Expr::val(Uuid::from(series.generation))),
        ("device", Expr::val(Uuid::from(series.device))),
        ("capability", Expr::val(capability(series.capability))),
        ("channel", Expr::val(Uuid::from(series.channel))),
    ]
}

const BOUNDARY: [&str; 2] = ["keep_seconds", "keep_nanos"];

pub(super) async fn registered(tx: &mut Transaction, binding: GraphBinding) -> Result<bool, Error> {
    Ok(registration(tx, binding)
        .await?
        .is_some_and(|(registered, _, _)| registered))
}

pub(super) async fn closed_without_registration(
    tx: &mut Transaction,
    binding: GraphBinding,
) -> Result<bool, Error> {
    Ok(registration(tx, binding).await? == Some((false, None, None)))
}

pub(super) async fn registration(
    tx: &mut Transaction,
    binding: GraphBinding,
) -> Result<Option<(bool, Option<i64>, Option<i32>)>, sqlx::Error> {
    let mut query = Query::select();
    query.column("registered").columns(BOUNDARY).from(RETENTION);
    for (name, value) in key(binding) {
        query.and_where(Expr::col(name).eq(value));
    }
    Ok(with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_optional)
    }))
}

// Retain the union of registrations, even across rebindings and restarts.
// A pre-existing expiry (including Clear) must survive registration.
pub(super) async fn register(tx: &mut Transaction, binding: GraphBinding) -> Result<(), Error> {
    let fields = key(binding);
    let columns = fields.iter().map(|(name, _)| *name);
    let conflict = OnConflict::columns(columns.clone())
        .value("registered", true)
        .to_owned();
    let initial = [
        Expr::val(DateTime::<Utc>::MIN_UTC.timestamp()),
        Expr::val(0_i32),
        Expr::val(true),
    ];
    let insert = Query::insert()
        .into_table(RETENTION)
        .columns(columns.chain(BOUNDARY).chain(["registered"]))
        .values_panic(fields.into_iter().map(|(_, value)| value).chain(initial))
        .on_conflict(conflict)
        .take();
    with_backend!(tx, |conn, builder| {
        execute!(*conn, builder, insert);
    });
    Ok(())
}

fn advance_statement(binding: GraphBinding, expiry: GraphExpiry) -> InsertStatement {
    let fields = key(binding);
    let columns = fields.iter().map(|(name, _)| *name);
    // Compare both parts under the upsert lock, not in a preceding read.
    // Nothing, including an older maintenance pass, can reopen a cleared graph.
    let time = |table: &'static str| Expr::tuple(BOUNDARY.map(|col| Expr::col((table, col))));
    let mut conflict = OnConflict::columns(columns.clone());
    conflict
        .update_columns(BOUNDARY)
        .action_and_where(Expr::col((RETENTION, "keep_seconds")).is_not_null());
    let boundary = match expiry {
        GraphExpiry::Before(at) => {
            conflict.action_and_where(time(RETENTION).lt(time("excluded")));
            [
                Expr::val(at.timestamp()),
                Expr::val(i64::from(at.timestamp_subsec_nanos())),
            ]
        }
        GraphExpiry::Clear => [Expr::val(None::<i64>), Expr::val(None::<i32>)],
    };
    let mut insert = Query::insert();
    insert
        .into_table(RETENTION)
        .columns(columns.chain(BOUNDARY));
    insert
        .values_panic(fields.into_iter().map(|(_, value)| value).chain(boundary))
        .on_conflict(conflict)
        .take()
}

impl Store {
    pub(crate) async fn tick_expiry(
        &self,
        binding: GraphBinding,
        fallback: &GraphPolicy,
        now: DateTime<Utc>,
    ) -> Result<bool, Error> {
        let mut tx = self.begin(Mode::Write).await?;
        // A stale recorder must never expire evidence after a replacement
        // disables expiry. Lock policy before generation, as in capture.
        let saved = policy::load(&mut tx, true).await?;
        let policy = configured(&saved.configuration, binding.series).unwrap_or(fallback);
        let Some(at) = policy
            .retention()
            .and_then(|age| now.checked_sub_signed(age))
        else {
            return Ok(false);
        };
        Self::advance(tx, binding, GraphExpiry::Before(at)).await
    }

    pub(crate) async fn expire_graph(
        &self,
        binding: GraphBinding,
        expiry: GraphExpiry,
    ) -> Result<bool, Error> {
        Self::advance(self.begin(Mode::Write).await?, binding, expiry).await
    }

    async fn advance(
        mut tx: Transaction,
        binding: GraphBinding,
        expiry: GraphExpiry,
    ) -> Result<bool, Error> {
        let statement = advance_statement(binding, expiry);
        // Expiry can precede registration, but once the source exists a new
        // binding's expiry must be ordered with the release inventory check.
        write::lock_generation(&mut tx, binding.series).await?;
        with_backend!(tx, |mut tx, builder| {
            let changed = execute!(tx, builder, statement);
            tx.commit().await?;
            Ok(changed == 1)
        })
    }
}

pub(super) fn cutoff(seconds: i64, nanos: i32) -> Result<DateTime<Utc>, sqlx::Error> {
    u32::try_from(nanos)
        .ok()
        .and_then(|n| DateTime::from_timestamp(seconds, n))
        .ok_or_else(|| sqlx::Error::Decode("invalid graph retention boundary".into()))
}

pub(super) fn expiry(seconds: Option<i64>, nanos: Option<i32>) -> Result<GraphExpiry, sqlx::Error> {
    match (seconds, nanos) {
        (None, None) => Ok(GraphExpiry::Clear),
        (Some(s), Some(n)) => Ok(GraphExpiry::Before(cutoff(s, n)?)),
        _ => Err(sqlx::Error::Decode(
            "partial graph retention boundary".into(),
        )),
    }
}

/// Narrow an already authorized graph read in the same snapshot as its data.
/// `None` means the entire binding has been cleared, not an absent policy.
pub(super) async fn retained(
    tx: &mut Transaction,
    mut scope: BindingScope,
) -> Result<Option<BindingScope>, Failure> {
    let mut query = Query::select();
    query.columns(BOUNDARY).from(RETENTION);
    for (name, value) in key(scope.into()) {
        query.and_where(Expr::col(name).eq(value));
    }
    // Even a new grant without its own retention row must see Expired,
    // not apparently complete history with silently missing samples.
    let released = series_row(scope.series)
        .columns(["released_seconds", "released_nanos"])
        .and_where(Expr::col("released_seconds").is_not_null())
        .take();
    query.union(UnionType::All, released);
    // Each side is an exact key lookup, at most two rows in one round trip.
    let rows: Vec<(Option<i64>, Option<i32>)> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_all)
    });
    for (seconds, nanos) in rows {
        match expiry(seconds, nanos)? {
            GraphExpiry::Clear => return Ok(None),
            GraphExpiry::Before(at) => scope.from = std::cmp::max(scope.from, at),
        }
    }
    Ok(Some(scope))
}
