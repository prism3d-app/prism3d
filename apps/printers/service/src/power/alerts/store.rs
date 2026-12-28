use prism3d_contracts::{
    host::devices_v1::{Assignment, Capability, DeviceError},
    observations::measurements_v1::Resource,
};
use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use uuid::Uuid;

use super::{Configuration, Policy, WATTS};
use crate::{
    database::{Pool, Transaction, expressions::lock, query_pool, query_tx},
    printers::job_alerts::render,
};

pub(super) const POLICY: &str = "power_alert_policy";
pub(super) const OUTBOX: &str = "power_alert_outbox";

fn select() -> SelectStatement {
    Query::select()
        .columns([
            "printer_id",
            "revision",
            "binding",
            "source_revision",
            "threshold",
            "destinations",
            "message",
            "enabled",
            "active",
            "after_ns",
        ])
        .from(POLICY)
        .take()
}

fn printer(id: Uuid) -> Expr {
    Expr::col("printer_id").eq(id)
}

pub(super) async fn policy(pool: &Pool, id: Uuid) -> sqlx::Result<Option<Policy>> {
    let select = select().and_where(printer(id)).take();
    query_pool!(pool, select, query_as_with, fetch_optional)
}

pub(super) async fn policies(pool: &Pool, enabled_only: bool) -> sqlx::Result<Vec<Policy>> {
    let mut select = select();
    if enabled_only {
        select.and_where(Expr::col("enabled").eq(true));
    }
    query_pool!(pool, select, query_as_with, fetch_all)
}

pub(super) async fn locked(tx: &mut Transaction<'_>, id: Uuid) -> sqlx::Result<Option<Policy>> {
    let mut select = select().and_where(printer(id)).take();
    lock(&mut select, tx.engine(), LockType::Update);
    query_tx!(tx, select, query_as_with, fetch_optional)
}

pub(super) async fn names(pool: &Pool) -> sqlx::Result<Vec<(Uuid, String)>> {
    let names = Query::select()
        .columns(["id", "name"])
        .from("printers")
        .take();
    query_pool!(pool, names, query_as_with, fetch_all)
}

pub(super) fn device_error(error: DeviceError) -> sqlx::Error {
    sqlx::Error::Protocol(error.to_string())
}

pub(super) async fn assignment(
    pool: &Pool,
    id: Uuid,
    revision: Uuid,
) -> sqlx::Result<Option<Assignment>> {
    let key = prism3d_contracts::host::devices_v1::BindingKey {
        resource: Resource::Machine(id.into()),
        capability: Capability::Power,
        revision: revision.into(),
    };
    match super::super::store::hold(pool, key).await {
        Ok((assignment, _tx)) => Ok(Some(assignment)),
        Err(DeviceError::BindingChanged) => Ok(None),
        Err(error) => Err(device_error(error)),
    }
}

pub(super) async fn meter(pool: &Pool, policy: &Policy) -> sqlx::Result<Option<Assignment>> {
    assignment(pool, policy.printer_id, policy.binding).await
}

pub(super) async fn save(
    tx: &mut Transaction<'_>,
    id: Uuid,
    old: Option<Policy>,
    config: Option<Configuration>,
    after: i64,
) -> sqlx::Result<Policy> {
    let revision = Uuid::new_v4();
    let policy = if let Some(config) = config {
        Policy {
            printer_id: id,
            revision,
            binding: config.binding,
            source_revision: config.source_revision,
            threshold: config.threshold,
            destinations: config.destinations,
            message: config.message,
            enabled: true,
            active: old.as_ref().is_some_and(|policy| policy.active),
            after_ns: old
                .as_ref()
                .map_or(after, |policy| std::cmp::max(after, policy.after_ns)),
        }
    } else {
        let mut saved = old.ok_or(sqlx::Error::RowNotFound)?;
        saved.enabled = false;
        saved.revision = revision;
        saved
    };
    let mut insert = Query::insert();
    let insert = insert
        .into_table(POLICY)
        .columns([
            "printer_id",
            "revision",
            "binding",
            "source_revision",
            "threshold",
            "destinations",
            "message",
            "enabled",
            "active",
            "after_ns",
        ])
        .values_panic([
            id.into(),
            policy.revision.into(),
            policy.binding.into(),
            policy.source_revision.into(),
            policy.threshold.into(),
            crate::postgres::json(&policy.destinations)?.into(),
            policy.message.as_str().into(),
            policy.enabled.into(),
            policy.active.into(),
            policy.after_ns.into(),
        ])
        .on_conflict(
            sea_query::OnConflict::column("printer_id")
                .update_columns([
                    "revision",
                    "binding",
                    "source_revision",
                    "threshold",
                    "destinations",
                    "message",
                    "enabled",
                    "active",
                    "after_ns",
                ])
                .to_owned(),
        )
        .take();
    query_tx!(&mut *tx, insert, query_with, execute)?;
    let cancel = Query::delete()
        .from_table(OUTBOX)
        .and_where(printer(id))
        .and_where(Expr::col("claimed").eq(false))
        .take();
    query_tx!(tx, cancel, query_with, execute)?;
    Ok(policy)
}

pub(super) async fn observe(
    tx: &mut Transaction<'_>,
    snapshot: &Policy,
    at: i64,
    watts: f64,
) -> sqlx::Result<()> {
    let Some(policy) = locked(tx, snapshot.printer_id).await? else {
        return Ok(());
    };
    if !policy.enabled || policy.revision != snapshot.revision || at <= policy.after_ns {
        return Ok(());
    }
    let above = watts > policy.threshold;
    let update = Query::update()
        .table(POLICY)
        .value("active", above)
        .value("after_ns", at)
        .and_where(printer(policy.printer_id))
        .take();
    query_tx!(&mut *tx, update, query_with, execute)?;
    if above && !policy.active {
        enqueue(tx, &policy, watts).await?;
    }
    Ok(())
}

async fn enqueue(tx: &mut Transaction<'_>, policy: &Policy, watts: f64) -> sqlx::Result<()> {
    let name = Query::select()
        .column("name")
        .from("printers")
        .and_where(Expr::col("id").eq(policy.printer_id))
        .take();
    let name: String = query_tx!(&mut *tx, name, query_scalar_with, fetch_one)?;
    // Substitute watts before the untrusted display name, so label text
    // cannot be interpreted as a placeholder.
    let message = render(&policy.message.replace(WATTS, &watts.to_string()), &name);
    let event = Uuid::new_v4();
    let mut insert = Query::insert();
    insert.into_table(OUTBOX).columns([
        "event_id",
        "destination_id",
        "revision",
        "printer_id",
        "policy_revision",
        "message",
        "queued_at",
    ]);
    for destination in &policy.destinations {
        insert.values_panic([
            Expr::val(event),
            Expr::val(destination.id),
            Expr::val(destination.revision),
            Expr::val(policy.printer_id),
            Expr::val(policy.revision),
            Expr::val(&message),
            tx.now(),
        ]);
    }
    query_tx!(tx, insert, query_with, execute).map(drop)
}
