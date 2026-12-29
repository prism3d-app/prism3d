use std::collections::{BTreeMap, BTreeSet};

use axum::http::StatusCode;
use chrono::NaiveDate;
use sea_query::{Expr, ExprTrait, Func, LockType, Order, Query, SelectStatement};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Pool, Transaction, expressions::lock, query_tx};
use crate::error::{ApiError, ApiResult, internal};
use crate::permissions::Access;
use crate::printers::hours::{HoursReading, HoursStore};

use super::{TaskDraft, Unit, schedule};
use crate::printers::maintenance::store::{LOG, visible_printers};

const TASKS: &str = "printer_maintenance_tasks";

#[derive(sqlx::FromRow, Serialize)]
pub(in crate::printers::maintenance) struct Task {
    id: Uuid,
    printer_id: Uuid,
    work: String,
    part: Option<String>,
    interval_count: Option<i32>,
    interval_unit: Option<String>,
    interval_hours: Option<i32>,
    enabled: bool,
    created_on: NaiveDate,
    last_done_on: Option<NaiveDate>,
    #[serde(skip)]
    created_print_progress: Option<i64>,
    #[serde(skip)]
    last_done_print_progress: Option<i64>,
}

#[derive(Serialize)]
pub(in crate::printers::maintenance) struct ScheduledTask {
    #[serde(flatten)]
    task: Task,
    due_on: Option<NaiveDate>,
    is_due: bool,
    due_at_print_seconds: Option<i64>,
    print_seconds_remaining: Option<i64>,
}

impl Task {
    fn scheduled(
        self,
        today: NaiveDate,
        hours: Option<&HoursReading>,
    ) -> sqlx::Result<ScheduledTask> {
        let due_on = schedule::date(
            self.interval_unit.as_deref(),
            self.interval_count,
            self.last_done_on.unwrap_or(self.created_on),
        )?;
        // A completion whose hours are unknown cannot fall back to the task's
        // creation hours: that would count print time before the work was done.
        let baseline = if self.last_done_on.is_some() {
            self.last_done_print_progress
        } else {
            self.created_print_progress
        };
        let print_seconds_remaining = schedule::seconds_remaining(
            self.interval_hours,
            baseline,
            hours.and_then(|reading| reading.progress_seconds),
        );
        let due_at_print_seconds = schedule::print_target(
            hours.and_then(|reading| reading.seconds),
            print_seconds_remaining,
        );
        Ok(ScheduledTask {
            is_due: self.enabled && schedule::due(today, due_on, print_seconds_remaining),
            task: self,
            due_on,
            due_at_print_seconds,
            print_seconds_remaining,
        })
    }
}

fn visible(actor: &Access) -> SelectStatement {
    let last_done = Query::select()
        .column("id")
        .from(LOG)
        .and_where(Expr::col("task_id").equals((TASKS, "id")))
        .order_by("performed_on", Order::Desc)
        .order_by("logged_at", Order::Desc)
        .order_by("id", Order::Desc)
        .limit(1)
        .take();
    Query::select()
        .columns(
            [
                "id",
                "printer_id",
                "work",
                "part",
                "interval_count",
                "interval_unit",
                "interval_hours",
                "enabled",
                "created_on",
                "created_print_progress",
            ]
            .map(|field| (TASKS, field)),
        )
        .expr_as(Expr::col((LOG, "performed_on")), "last_done_on")
        .expr_as(
            Expr::col((LOG, "print_progress")),
            "last_done_print_progress",
        )
        .from(TASKS)
        .left_join(LOG, Expr::col((LOG, "id")).in_subquery(last_done))
        .and_where(
            Expr::col((TASKS, "printer_id"))
                .in_subquery(visible_printers(actor).column("id").take()),
        )
        .take()
}

pub(in crate::printers::maintenance) async fn tasks(
    tx: &mut Transaction<'_>,
    actor: &Access,
    today: NaiveDate,
    hours: &BTreeMap<Uuid, HoursReading>,
) -> sqlx::Result<Vec<ScheduledTask>> {
    let rows: Vec<Task> = query_tx!(tx, visible(actor), query_as_with, fetch_all)?;
    rows.into_iter()
        .map(|task| {
            let reading = hours.get(&task.printer_id);
            task.scheduled(today, reading)
        })
        .collect()
}

#[derive(Serialize)]
pub(super) struct Due {
    counts: BTreeMap<Uuid, usize>,
}

pub(super) async fn due(pool: &Pool, actor: &Access, today: NaiveDate) -> sqlx::Result<Due> {
    let mut tx = pool.read().await?;
    let query = visible(actor)
        .and_where(Expr::col((TASKS, "enabled")).eq(true))
        .take();
    let active: Vec<Task> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    let printers: BTreeSet<_> = active
        .iter()
        .filter(|task| task.interval_hours.is_some())
        .map(|task| task.printer_id)
        .collect();
    let hours =
        HoursStore::current_many(&mut tx, &printers.into_iter().collect::<Vec<_>>()).await?;
    tx.commit().await?;
    let mut counts = BTreeMap::new();
    for task in active {
        let printer = task.printer_id;
        if task.scheduled(today, hours.get(&printer))?.is_due {
            *counts.entry(printer).or_insert(0) += 1;
        }
    }
    Ok(Due { counts })
}

pub(super) async fn insert(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    id: Uuid,
    created_on: NaiveDate,
    print_progress: Option<i64>,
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
            "interval_hours",
            "created_on",
            "created_print_progress",
        ])
        .values_panic([
            id.into(),
            printer.into(),
            draft.work.as_str().into(),
            draft.part.as_deref().into(),
            draft.interval_count.into(),
            draft.interval_unit.map(Unit::name).into(),
            draft.interval_hours.into(),
            created_on.into(),
            print_progress.into(),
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
    print_progress: Option<i64>,
) -> ApiResult<()> {
    let query = Query::update()
        .table(TASKS)
        .value("work", draft.work)
        .value("part", draft.part)
        .value("interval_count", draft.interval_count)
        .value("interval_unit", draft.interval_unit.map(Unit::name))
        .value("interval_hours", draft.interval_hours)
        .value(
            "created_print_progress",
            Func::coalesce([
                Expr::col("created_print_progress"),
                Expr::val(print_progress),
            ]),
        )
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
