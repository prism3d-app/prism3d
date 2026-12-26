//! Machines' graph key directory and pending retirements. A binding is
//! discoverable even when capture is off; no reading belongs in this store.

use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    measurements_v1::{BindingScope, Capability, ChannelId, Resource},
    printer_v1::series,
};
use sea_query::{Expr, ExprTrait, OnConflict, Query, SelectStatement};
use uuid::Uuid;

use crate::{
    database::{Pool, Transaction, query_pool, query_tx},
    printers::store::{Connection, lock_binding},
};

#[cfg(test)]
mod tests;

const BINDINGS: &str = "printer_history_bindings";
const IDENTITY: [&str; 4] = ["printer_id", "connection_revision", "capability", "channel"];

/// One label candidate from the poll, before collapsing duplicate keys.
#[derive(Clone, Copy)]
pub(in crate::printers) struct Channel<'a> {
    pub key: &'a str,
    pub capability: Capability,
    pub channel: ChannelId,
}

fn kind(capability: Capability) -> sqlx::Result<&'static str> {
    match capability {
        Capability::Temperature => Ok("temperature"),
        Capability::FanSpeed => Ok("fan"),
        Capability::Power | Capability::Energy | Capability::RelativeHumidity => Err(
            sqlx::Error::Protocol("not a printer history capability".into()),
        ),
    }
}

#[derive(sqlx::FromRow)]
struct Binding {
    printer_id: Uuid,
    connection_revision: Uuid,
    capability: String,
    channel: Uuid,
    browser_key: Option<String>,
    first_seconds: i64,
    first_nanos: i32,
}

impl Binding {
    fn scope(&self) -> sqlx::Result<BindingScope> {
        let machine = self.printer_id.into();
        let revision = self.connection_revision.into();
        let capability = match self.capability.as_str() {
            "temperature" => Capability::Temperature,
            "fan" => Capability::FanSpeed,
            _ => return Err(sqlx::Error::Protocol("unknown printer capability".into())),
        };
        let nanos = u32::try_from(self.first_nanos)
            .map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
        let from = DateTime::from_timestamp(self.first_seconds, nanos)
            .ok_or_else(|| sqlx::Error::Protocol("invalid printer binding instant".into()))?;
        Ok(BindingScope {
            resource: Resource::Machine(machine),
            revision,
            series: series(machine, revision, capability, self.channel.into()),
            from,
            until: None,
        })
    }
}

fn columns() -> impl Iterator<Item = &'static str> {
    IDENTITY
        .into_iter()
        .chain(["browser_key", "first_seconds", "first_nanos"])
}

fn bindings() -> SelectStatement {
    Query::select().columns(columns()).from(BINDINGS).take()
}

fn connection(id: Uuid, revision: Uuid) -> Expr {
    Expr::col("printer_id")
        .eq(id)
        .and(Expr::col("connection_revision").eq(revision))
}

// Being offline does not disconnect a saved printer. The same predicate
// excludes pending retirements from reads and live bindings from cleanup.
fn current() -> Expr {
    Expr::exists(
        Query::select()
            .expr(1)
            .from("printers")
            .and_where(Expr::col("id").equals((BINDINGS, "printer_id")))
            .and_where(Expr::col("connection_revision").equals((BINDINGS, "connection_revision")))
            .and_where(Expr::col("address").is_not_null())
            .take(),
    )
}

/// Resolve only a unique browser key at this exact current revision.
pub(in crate::printers) async fn resolve(
    pool: &Pool,
    id: Uuid,
    revision: Uuid,
    key: &str,
) -> sqlx::Result<Option<BindingScope>> {
    let query = bindings()
        .and_where(connection(id, revision))
        .and_where(current())
        .and_where(Expr::col("browser_key").eq(key))
        .limit(2)
        .take();
    let rows: Vec<Binding> = query_pool!(pool, query, query_as_with, fetch_all)?;
    match rows.as_slice() {
        [only] => only.scope().map(Some),
        _ => Ok(None),
    }
}

/// Remember new channels and label changes, returning all known scopes.
/// A replaced or removed session gets `None`, never its successor's channels.
pub(in crate::printers) async fn observe(
    pool: &Pool,
    printer: &Connection,
    at: DateTime<Utc>,
    channels: &[Channel<'_>],
) -> sqlx::Result<Option<Vec<BindingScope>>> {
    poll(pool, printer, Some((at, channels))).await
}

/// Include temporarily missing and ambiguously labelled channels in outages.
pub(in crate::printers) async fn known(
    pool: &Pool,
    printer: &Connection,
) -> sqlx::Result<Option<Vec<BindingScope>>> {
    poll(pool, printer, None).await
}

async fn poll(
    pool: &Pool,
    printer: &Connection,
    report: Option<(DateTime<Utc>, &[Channel<'_>])>,
) -> sqlx::Result<Option<Vec<BindingScope>>> {
    let mut tx = pool.begin().await?;
    if !lock_binding(&mut tx, printer).await? {
        tx.rollback().await?;
        return Ok(None);
    }
    let query = bindings()
        .and_where(connection(printer.id, printer.revision))
        .take();
    let mut rows: Vec<Binding> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    if let Some((at, channels)) = report
        && save_changes(&mut tx, printer, at, channels, &rows).await?
    {
        rows = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    }
    let scopes = rows
        .iter()
        .map(Binding::scope)
        .collect::<sqlx::Result<_>>()?;
    tx.commit().await?;
    Ok(Some(scopes))
}

type Labels<'a> = BTreeMap<(&'a str, Uuid), Option<&'a str>>;

// Distinct channels may share a key: keep both so that even a partial
// report or a restart cannot silently select the first one. A repeated
// hardware channel, however, has no trustworthy label to save.
fn label_changes<'a>(channels: &[Channel<'a>], saved: &'a [Binding]) -> sqlx::Result<Labels<'a>> {
    let mut changes = Labels::new();
    let mut ambiguous = HashSet::new();
    for input in channels {
        let sensor = (kind(input.capability)?, Uuid::from(input.channel));
        changes
            .entry(sensor)
            .and_modify(|key| {
                ambiguous.extend(key.take());
                ambiguous.insert(input.key);
            })
            .or_insert(Some(input.key));
    }
    for key in changes.values_mut() {
        if key.is_some_and(|key| ambiguous.contains(key)) {
            *key = None;
        }
    }
    for row in saved {
        let sensor = (row.capability.as_str(), row.channel);
        let label = row.browser_key.as_deref();
        // An absent channel must not inherit an ambiguous key either.
        if label.is_some_and(|key| ambiguous.contains(key)) {
            changes.entry(sensor).or_insert(None);
        }
        if changes.get(&sensor) == Some(&label) {
            changes.remove(&sensor);
        }
    }
    Ok(changes)
}

async fn save_changes(
    tx: &mut Transaction<'_>,
    printer: &Connection,
    at: DateTime<Utc>,
    channels: &[Channel<'_>],
    saved: &[Binding],
) -> sqlx::Result<bool> {
    let changes = label_changes(channels, saved)?;
    if changes.is_empty() {
        return Ok(false);
    }
    let mut insert = Query::insert();
    insert.into_table(BINDINGS).columns(columns()).on_conflict(
        OnConflict::columns(IDENTITY)
            .update_column("browser_key")
            .to_owned(),
    );
    for ((capability, channel), key) in changes {
        insert.values_panic([
            printer.id.into(),
            printer.revision.into(),
            capability.into(),
            channel.into(),
            key.into(),
            at.timestamp().into(),
            i64::from(at.timestamp_subsec_nanos()).into(),
        ]);
    }
    query_tx!(tx, insert, query_with, execute)?;
    Ok(true)
}

/// Return disconnected scopes until the owner has acknowledged retirement.
pub(in crate::printers) async fn stale(pool: &Pool) -> sqlx::Result<Vec<BindingScope>> {
    let query = bindings().and_where(current().not()).take();
    let rows: Vec<Binding> = query_pool!(pool, query, query_as_with, fetch_all)?;
    rows.iter().map(Binding::scope).collect()
}

/// Acknowledge only the exact retired scope. Repeated acknowledgments are safe.
pub(in crate::printers) async fn forget(pool: &Pool, scope: BindingScope) -> sqlx::Result<()> {
    let Resource::Machine(machine) = scope.resource else {
        return Ok(());
    };
    let sensor = scope.series;
    if scope.until.is_some()
        || series(machine, scope.revision, sensor.capability, sensor.channel) != sensor
    {
        return Ok(());
    }
    let delete = Query::delete()
        .from_table(BINDINGS)
        .and_where(connection(machine.into(), scope.revision.into()))
        .and_where(Expr::col("capability").eq(kind(sensor.capability)?))
        .and_where(Expr::col("channel").eq(Uuid::from(sensor.channel)))
        .and_where(Expr::col("first_seconds").eq(scope.from.timestamp()))
        .and_where(Expr::col("first_nanos").eq(i64::from(scope.from.timestamp_subsec_nanos())))
        .and_where(current().not())
        .take();
    query_pool!(pool, delete, query_with, execute).map(drop)
}
