use axum::http::StatusCode;
use chrono::{DateTime, NaiveDate, Utc};
use prism3d_contracts::host::identity_v1::ProfileId;
use prism3d_contracts::machines::MachineId;
use sea_query::{Expr, ExprTrait, LockType, Order, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Draft;
use crate::database::{Pool, Transaction, expressions::lock, query_tx};
use crate::error::{ApiError, ApiResult, internal};
use crate::permissions::Access;

const LOG: &str = "printer_maintenance";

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
    #[sqlx(skip)]
    can_correct: bool,
}

#[derive(Serialize)]
pub(super) struct Log {
    printers: Vec<Printer>,
    entries: Vec<Entry>,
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

pub(super) async fn list(pool: &Pool, actor: &Access) -> sqlx::Result<Log> {
    let mut tx = pool.read().await?;
    let visible = Query::select()
        .from("printers")
        .and_where(Expr::col("address").is_not_null())
        .and_where(scope(actor))
        .take();
    let registry = visible
        .clone()
        .columns(["id", "name", "model", "location"])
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
        ])
        .from(LOG)
        .and_where(Expr::col("printer_id").in_subquery(visible.clone().column("id").take()))
        .order_by("performed_on", Order::Desc)
        .order_by("logged_at", Order::Desc)
        .order_by("id", Order::Desc)
        .take();
    let mut entries: Vec<Entry> = query_tx!(&mut tx, log, query_as_with, fetch_all)?;
    tx.commit().await?;
    for printer in &mut printers {
        printer.model = printer
            .model
            .as_deref()
            .and_then(super::super::models::find)
            .map(|model| model.name.to_owned());
    }
    for entry in &mut entries {
        entry.can_correct = can_correct(actor, entry.author_id);
    }
    Ok(Log { printers, entries })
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

pub(super) async fn require_editor(
    tx: &mut Transaction<'_>,
    printer: MachineId,
    entry: EntryId,
    actor: &Access,
) -> ApiResult<()> {
    let mut selected = Query::select()
        .column("author_id")
        .from(LOG)
        .and_where(Expr::col("printer_id").eq(Uuid::from(printer)))
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    lock(&mut selected, tx.engine(), LockType::Update);
    let author: Uuid = query_tx!(tx, selected, query_scalar_with, fetch_optional)
        .map_err(internal("lock printer maintenance entry"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    can_correct(actor, author)
        .then_some(())
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))
}

pub(super) async fn add(
    tx: &mut Transaction<'_>,
    printer: MachineId,
    author: ProfileId,
    draft: Draft,
) -> sqlx::Result<()> {
    let insert = Query::insert()
        .into_table(LOG)
        .columns([
            "id",
            "printer_id",
            "author_id",
            "performed_on",
            "work",
            "part",
            "note",
        ])
        .values_panic([
            Uuid::new_v4().into(),
            Uuid::from(printer).into(),
            Uuid::from(author).into(),
            draft.performed_on.into(),
            draft.work.into(),
            draft.part.into(),
            draft.note.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map(drop)
}

pub(super) async fn correct(
    tx: &mut Transaction<'_>,
    entry: EntryId,
    draft: Draft,
) -> sqlx::Result<()> {
    let update = Query::update()
        .table(LOG)
        .value("performed_on", draft.performed_on)
        .value("work", draft.work)
        .value("part", draft.part)
        .value("note", draft.note)
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    query_tx!(tx, update, query_with, execute).map(drop)
}

pub(super) async fn remove(tx: &mut Transaction<'_>, entry: EntryId) -> sqlx::Result<()> {
    let delete = Query::delete()
        .from_table(LOG)
        .and_where(Expr::col("id").eq(entry.0))
        .take();
    query_tx!(tx, delete, query_with, execute).map(drop)
}
