use std::collections::BTreeSet;

use axum::http::StatusCode;
use chrono::{DateTime, NaiveDate, Utc};
use prism3d_contracts::host::identity_v1::ProfileId;
use prism3d_contracts::machines::MachineId;
use sea_query::{Expr, ExprTrait, LockType, Order, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Draft, calendar, meter, recommendations};
use crate::database::{Pool, Transaction, expressions::lock, query_tx};
use crate::error::{ApiError, ApiResult, internal};
use crate::permissions::Access;
use crate::printers::hours::HoursStore;
use crate::printers::parts::PartUse;

pub(super) const LOG: &str = "printer_maintenance";

#[derive(Clone, Copy, Deserialize, Serialize, sqlx::Type)]
#[serde(transparent)]
#[sqlx(transparent)]
pub(super) struct EntryId(Uuid);

#[derive(Serialize, sqlx::FromRow)]
struct Printer {
    id: Uuid,
    name: String,
    model: Option<String>,
    location: Option<String>,
    #[sqlx(skip)]
    print_hours: meter::View,
    #[serde(skip)]
    maintenance_recommendations_enabled: bool,
    #[sqlx(skip)]
    recommendations: Option<recommendations::Availability>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Entry {
    id: EntryId,
    printer_id: Uuid,
    author_id: Uuid,
    performed_on: NaiveDate,
    logged_at: DateTime<Utc>,
    work: String,
    part: Option<String>,
    note: Option<String>,
    task_id: Option<Uuid>,
    #[sqlx(json(nullable))]
    part_used: Option<PartUse>,
    #[sqlx(skip)]
    can_correct: bool,
}

#[derive(Serialize)]
pub(super) struct Log {
    printers: Vec<Printer>,
    entries: Vec<Entry>,
    tasks: Vec<calendar::ScheduledTask>,
    today: NaiveDate,
}

fn can_correct(actor: &Access, author: Uuid) -> bool {
    actor.is_admin() || actor.profile() == author.into()
}

fn scope(actor: &Access) -> Expr {
    match actor {
        Access::User {
            printer_ids: Some(ids),
            ..
        } => Expr::col("id").is_in(ids.iter().copied()),
        Access::User {
            printer_ids: None, ..
        }
        | Access::Admin { .. } => Expr::val(true),
    }
}

pub(super) fn visible_printers(actor: &Access) -> sea_query::SelectStatement {
    Query::select()
        .from("printers")
        .and_where(Expr::col("address").is_not_null())
        .and_where(scope(actor))
        .take()
}

pub(super) async fn list(pool: &Pool, actor: &Access) -> sqlx::Result<Log> {
    let mut tx = pool.read().await?;
    let mut visible = visible_printers(actor);
    let today = calendar::today();
    let registry = visible
        .clone()
        .columns(["id", "name", "model", "location", recommendations::ENABLED])
        .order_by("name", Order::Asc)
        .order_by("id", Order::Asc)
        .take();
    let mut printers: Vec<Printer> = query_tx!(&mut tx, registry, query_as_with, fetch_all)?;
    let log = Query::select()
        .columns([
            "id",
            "printer_id",
            "author_id",
            "performed_on",
            "logged_at",
            "work",
            "part",
            "note",
            "task_id",
            "part_used",
        ])
        .from(LOG)
        .and_where(Expr::col("printer_id").in_subquery(visible.column("id").take()))
        .order_by("performed_on", Order::Desc)
        .order_by("logged_at", Order::Desc)
        .order_by("id", Order::Desc)
        .take();
    let mut entries: Vec<Entry> = query_tx!(&mut tx, log, query_as_with, fetch_all)?;
    let ids: Vec<_> = printers.iter().map(|printer| printer.id).collect();
    let hours = HoursStore::current_many(&mut tx, &ids).await?;
    let tasks = calendar::tasks(&mut tx, actor, today, &hours).await?;
    tx.commit().await?;
    let needs_hours: BTreeSet<_> = tasks
        .iter()
        .filter_map(calendar::ScheduledTask::printer_needing_hours)
        .collect();
    for printer in &mut printers {
        let reading = hours.get(&printer.id);
        printer.recommendations = recommendations::availability(
            printer.model.as_deref(),
            printer.maintenance_recommendations_enabled,
            needs_hours.contains(&printer.id)
                && reading.and_then(|reading| reading.seconds).is_none(),
        );
        printer.model = printer
            .model
            .as_deref()
            .and_then(super::super::models::find)
            .map(|model| model.name.to_owned());
        if let Some(reading) = reading {
            printer.print_hours = reading.into();
        }
    }
    for entry in &mut entries {
        entry.can_correct = can_correct(actor, entry.author_id);
    }
    Ok(Log {
        printers,
        entries,
        tasks,
        today,
    })
}

pub(super) async fn lock_printer(tx: &mut Transaction<'_>, printer: MachineId) -> ApiResult<()> {
    let mut saved = Query::select()
        .expr(1)
        .from("printers")
        .and_where(Expr::col("id").eq(Uuid::from(printer)))
        .and_where(Expr::col("address").is_not_null())
        .take();
    lock(&mut saved, tx.engine(), LockType::Share);
    let exists: Option<i32> = query_tx!(tx, saved, query_scalar_with, fetch_optional)
        .map_err(internal("lock saved printer for maintenance"))?;
    exists
        .map(|_| ())
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))
}

#[derive(sqlx::FromRow)]
pub(super) struct LockedEntry {
    author_id: Uuid,
    pub(super) task_id: Option<Uuid>,
    pub(super) performed_on: NaiveDate,
    #[sqlx(json(nullable))]
    pub(super) part_used: Option<PartUse>,
}

pub(super) async fn require_editor(
    tx: &mut Transaction<'_>,
    printer: MachineId,
    entry: EntryId,
    actor: &Access,
) -> ApiResult<LockedEntry> {
    let mut selected = Query::select()
        .columns(["author_id", "task_id", "performed_on", "part_used"])
        .from(LOG)
        .and_where(Expr::col("printer_id").eq(Uuid::from(printer)))
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    lock(&mut selected, tx.engine(), LockType::Update);
    let row: LockedEntry = query_tx!(tx, selected, query_as_with, fetch_optional)
        .map_err(internal("lock printer maintenance entry"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    can_correct(actor, row.author_id)
        .then_some(row)
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))
}

pub(super) struct Completion {
    pub(super) task: Uuid,
    pub(super) print_progress: Option<i64>,
}

pub(super) async fn add(
    tx: &mut Transaction<'_>,
    printer: MachineId,
    author: ProfileId,
    draft: Draft,
    completion: Option<Completion>,
) -> sqlx::Result<EntryId> {
    let id = Uuid::new_v4();
    let insert = Query::insert()
        .into_table(LOG)
        .columns([
            "id",
            "printer_id",
            "author_id",
            "performed_on",
            "logged_at",
            "work",
            "part",
            "note",
            "task_id",
            "print_progress",
        ])
        .values_panic([
            id.into(),
            Uuid::from(printer).into(),
            Uuid::from(author).into(),
            draft.performed_on.into(),
            Utc::now().into(),
            draft.work.into(),
            draft.part.into(),
            draft.note.into(),
            completion.as_ref().map(|completion| completion.task).into(),
            completion
                .and_then(|completion| completion.print_progress)
                .into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map(|_| EntryId(id))
}

pub(super) enum ProgressChange {
    Unchanged,
    Replace(Option<i64>),
}

pub(super) async fn correct(
    tx: &mut Transaction<'_>,
    entry: EntryId,
    draft: Draft,
    progress: ProgressChange,
    part_used: Option<PartUse>,
) -> sqlx::Result<()> {
    let mut update = Query::update()
        .table(LOG)
        .value("performed_on", draft.performed_on)
        .value("work", draft.work)
        .value("part", draft.part)
        .value("note", draft.note)
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    if let ProgressChange::Replace(progress) = progress {
        update.value("print_progress", progress);
    }
    if let Some(part_used) = part_used {
        update.value("part_used", crate::postgres::json(part_used)?);
    }
    query_tx!(tx, update, query_with, execute).map(drop)
}

pub(super) async fn remove(tx: &mut Transaction<'_>, entry: EntryId) -> sqlx::Result<()> {
    let delete = Query::delete()
        .from_table(LOG)
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    query_tx!(tx, delete, query_with, execute).map(drop)
}
