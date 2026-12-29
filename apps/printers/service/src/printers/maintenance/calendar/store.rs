use std::collections::BTreeMap;

use axum::http::StatusCode;
use chrono::NaiveDate;
use sea_query::{Expr, ExprTrait, Func, LockType, Query, SelectStatement};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Pool, Transaction, expressions::lock, query_tx};
use crate::error::{ApiError, ApiResult, internal};
use crate::permissions::Access;

use super::{TaskDraft, Unit};
use crate::printers::maintenance::store::{LOG, visible_printers};

const TASKS: &str = "printer_maintenance_tasks";

#[derive(sqlx::FromRow, Serialize)]
pub(in crate::printers::maintenance) struct Task {
    id: Uuid,
    printer_id: Uuid,
    work: String,
    part: Option<String>,
    interval_count: i32,
    #[sqlx(try_from = "String")]
    interval_unit: Unit,
    enabled: bool,
    created_on: NaiveDate,
    last_done_on: Option<NaiveDate>,
}

#[derive(Serialize)]
pub(in crate::printers::maintenance) struct ScheduledTask {
    #[serde(flatten)]
    task: Task,
    due_on: Option<NaiveDate>,
}

impl Task {
    fn due_on(&self) -> Option<NaiveDate> {
        self.interval_unit.after(
            self.last_done_on.unwrap_or(self.created_on),
            self.interval_count,
        )
    }
}

fn visible(actor: &Access) -> SelectStatement {
    let last_done = Query::select()
        .expr(Func::max(Expr::col("performed_on")))
        .from(LOG)
        .and_where(Expr::col("task_id").equals((TASKS, "id")))
        .take();
    Query::select()
        .columns([
            "id",
            "printer_id",
            "work",
            "part",
            "interval_count",
            "interval_unit",
            "enabled",
            "created_on",
        ])
        .expr_as(
            Expr::SubQuery(None, Box::new(last_done.into())),
            "last_done_on",
        )
        .from(TASKS)
        .and_where(Expr::col("printer_id").in_subquery(visible_printers(actor).column("id").take()))
        .take()
}

pub(in crate::printers::maintenance) async fn tasks(
    tx: &mut Transaction<'_>,
    actor: &Access,
) -> sqlx::Result<Vec<ScheduledTask>> {
    let rows: Vec<Task> = query_tx!(tx, visible(actor), query_as_with, fetch_all)?;
    Ok(rows
        .into_iter()
        .map(|task| ScheduledTask {
            due_on: task.due_on(),
            task,
        })
        .collect())
}

#[derive(Serialize)]
pub(super) struct Due {
    counts: BTreeMap<Uuid, usize>,
}

pub(super) async fn due(pool: &Pool, actor: &Access, today: NaiveDate) -> sqlx::Result<Due> {
    let mut tx = pool.read().await?;
    let query = visible(actor)
        .and_where(Expr::col("enabled").eq(true))
        .take();
    let active: Vec<Task> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    tx.commit().await?;
    let mut counts = BTreeMap::new();
    for task in active {
        if task.due_on().is_some_and(|date| date <= today) {
            *counts.entry(task.printer_id).or_insert(0) += 1;
        }
    }
    Ok(Due { counts })
}

pub(super) async fn insert(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    id: Uuid,
    created_on: NaiveDate,
    draft: &TaskDraft,
) -> sqlx::Result<()> {
    let insert = Query::insert()
        .into_table(TASKS)
        .columns([
            "id",
            "printer_id",
            "work",
            "part",
            "interval_count",
            "interval_unit",
            "created_on",
        ])
        .values_panic([
            id.into(),
            printer.into(),
            draft.work.as_str().into(),
            draft.part.as_deref().into(),
            draft.interval_count.into(),
            draft.interval_unit.name().into(),
            created_on.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map(drop)
}

fn identified(printer: Uuid, task: Uuid) -> Expr {
    Expr::col("printer_id")
        .eq(printer)
        .and(Expr::col("id").eq(task))
}

pub(super) async fn edit(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    task: Uuid,
    draft: TaskDraft,
    enabled: bool,
) -> ApiResult<()> {
    let query = Query::update()
        .table(TASKS)
        .value("work", draft.work)
        .value("part", draft.part)
        .value("interval_count", draft.interval_count)
        .value("interval_unit", draft.interval_unit.name())
        .value("enabled", enabled)
        .and_where(identified(printer, task))
        .take();
    let rows = query_tx!(tx, query, query_with, execute)
        .map_err(internal("update maintenance task"))?
        .rows_affected();
    found(rows)
}

pub(super) async fn remove(tx: &mut Transaction<'_>, printer: Uuid, task: Uuid) -> ApiResult<()> {
    let query = Query::delete()
        .from_table(TASKS)
        .and_where(identified(printer, task))
        .take();
    let rows = query_tx!(tx, query, query_with, execute)
        .map_err(internal("remove maintenance task"))?
        .rows_affected();
    found(rows)
}

fn found(rows: u64) -> ApiResult<()> {
    (rows == 1)
        .then_some(())
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))
}

pub(super) async fn active_description(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    task: Uuid,
) -> ApiResult<(String, Option<String>)> {
    let mut query = Query::select()
        .columns(["enabled", "work", "part"])
        .from(TASKS)
        .and_where(identified(printer, task))
        .take();
    // Keep the task's enabled state, name and part stable until its log entry commits.
    lock(&mut query, tx.engine(), LockType::Share);
    let (active, work, part): (bool, String, Option<String>) =
        query_tx!(tx, query, query_as_with, fetch_optional)
            .map_err(internal("read maintenance task for completion"))?
            .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    if !active {
        return Err(ApiError::CodedRefusal {
            code: "maintenance_task_off",
            reason: "Turn the task on before marking it done.",
        });
    }
    Ok((work, part))
}
