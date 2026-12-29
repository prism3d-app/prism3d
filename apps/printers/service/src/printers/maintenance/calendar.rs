//! A schedule counts from the log, not a second record of completed work.
pub(super) mod schedule;
pub(super) mod store;

use axum::Json;
use axum::Router;
use axum::extract::{Extension, Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::routing::{post, put};
use chrono::{Datelike, NaiveDate, Utc};
use serde::Deserialize;
use uuid::Uuid;

use crate::app::AppState;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::{Access, Action};

use super::{
    Draft, PART_LIMIT, WORK_LIMIT, check_displayed_access, checked_text, commit, meter, write,
};
use schedule::{Count, Unit};

pub(super) use store::{ScheduledTask, tasks};

const TASKS: &str = "/api/printers/{id}/maintenance-tasks";
const TASK: &str = "/api/printers/{id}/maintenance-tasks/{task}";
const COMPLETE: &str = "/api/printers/{id}/maintenance-tasks/{task}/complete";
const DUE: &str = "/api/printers/maintenance-due";

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(TASKS, post(add))
        .route(TASK, put(edit).delete(remove))
        .route(COMPLETE, post(complete))
        .route(DUE, axum::routing::get(due))
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    matches!(
        (method, route),
        (&Method::POST, COMPLETE) | (&Method::GET | &Method::HEAD, DUE)
    )
}

// There is no configured workshop time zone. Use one shared date so visits
// from different time zones agree about due work and one-click completion.
pub(super) fn today() -> NaiveDate {
    Utc::now().date_naive()
}

pub(super) fn performed_date(date: NaiveDate, today: NaiveDate) -> ApiResult<()> {
    if date.year() < 1 || date > today {
        return Err(ApiError::CodedRefusal {
            code: "maintenance_date",
            reason: "Enter a date on or before today.",
        });
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskDraft {
    work: String,
    part: Option<String>,
    interval_count: Option<f64>,
    interval_unit: Option<Unit>,
    interval_hours: Option<f64>,
}

pub(super) struct TaskSpec {
    pub(super) work: String,
    pub(super) part: Option<String>,
    pub(super) interval_count: Option<Count>,
    pub(super) interval_unit: Option<Unit>,
    pub(super) interval_hours: Option<Count>,
}

impl TaskDraft {
    fn validate(self) -> ApiResult<TaskSpec> {
        let work = checked_text(Some(self.work), WORK_LIMIT, "maintenance_work")?.ok_or(
            ApiError::CodedRefusal {
                code: "maintenance_work",
                reason: "Enter a task name.",
            },
        )?;
        let part = checked_text(self.part, PART_LIMIT, "maintenance_part")?;
        let (interval_count, interval_hours) =
            schedule::validate(self.interval_count, self.interval_unit, self.interval_hours)?;
        Ok(TaskSpec {
            work,
            part,
            interval_count,
            interval_unit: self.interval_unit,
            interval_hours,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTask {
    task: TaskDraft,
    last_done_on: Option<NaiveDate>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditTask {
    task: TaskDraft,
    enabled: bool,
}

async fn add(
    State(state): State<AppState>,
    Path(printer): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<NewTask>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let NewTask { task, last_done_on } = body.map_err(unread_body)?.0;
    let task = task.validate()?;
    let (mut tx, actor, _grant) =
        write(&state, &headers, printer.into(), Action::Administer).await?;
    let date = today();
    if let Some(last_done) = last_done_on {
        performed_date(last_done, date)?;
    }
    let id = Uuid::new_v4();
    let progress = meter::task_start(&mut tx, printer, task.interval_hours.is_some()).await?;
    store::insert(&mut tx, printer, id, date, progress, &task)
        .await
        .map_err(internal("create maintenance task"))?;
    if let Some(last_done) = last_done_on {
        record(
            &mut tx,
            printer,
            id,
            &actor,
            last_done,
            (task.work, task.part),
        )
        .await?;
    }
    commit(tx, &state, printer.into(), StatusCode::CREATED).await
}

async fn edit(
    State(state): State<AppState>,
    Path((printer, task)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    body: Result<Json<EditTask>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let EditTask {
        task: draft,
        enabled,
    } = body.map_err(unread_body)?.0;
    let draft = draft.validate()?;
    let (mut tx, _, _grant) = write(&state, &headers, printer.into(), Action::Administer).await?;
    let progress = edit_progress(&mut tx, printer, task, &draft).await?;
    store::edit(&mut tx, printer, task, draft, enabled, progress).await?;
    commit(tx, &state, printer.into(), StatusCode::NO_CONTENT).await
}

async fn edit_progress(
    tx: &mut crate::database::Transaction<'_>,
    printer: Uuid,
    task: Uuid,
    draft: &TaskSpec,
) -> ApiResult<Option<i64>> {
    if draft.interval_hours.is_none() {
        return Ok(None);
    }
    let progress = meter::task_start(tx, printer, false).await?;
    if progress.is_none() && !store::has_hours_baseline(tx, printer, task).await? {
        return Err(meter::hours_required());
    }
    Ok(progress)
}

async fn remove(
    State(state): State<AppState>,
    Path((printer, task)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let (mut tx, _, _grant) = write(&state, &headers, printer.into(), Action::Administer).await?;
    store::remove(&mut tx, printer, task).await?;
    commit(tx, &state, printer.into(), StatusCode::NO_CONTENT).await
}

async fn complete(
    State(state): State<AppState>,
    Path((printer, task)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> ApiResult<(StatusCode, Json<super::store::EntryId>)> {
    let printer_id = printer.into();
    let (mut tx, actor, _grant) = write(
        &state,
        &headers,
        printer_id,
        Action::Assign {
            machine: printer_id,
        },
    )
    .await?;
    meter::lock(&mut tx, printer).await?;
    let description = store::active_description(&mut tx, printer, task).await?;
    let entry = record(&mut tx, printer, task, &actor, today(), description).await?;
    commit(tx, &state, printer.into(), StatusCode::CREATED).await?;
    Ok((StatusCode::CREATED, Json(entry)))
}

async fn record(
    tx: &mut crate::database::Transaction<'_>,
    printer: Uuid,
    task: Uuid,
    actor: &Access,
    performed_on: NaiveDate,
    (work, part): (String, Option<String>),
) -> ApiResult<super::store::EntryId> {
    let draft = Draft {
        work,
        performed_on,
        part,
        note: None,
        stock_part_id: None,
    };
    let print_progress = meter::completion(tx, printer, performed_on).await?;
    let completion = super::store::Completion {
        task,
        print_progress,
    };
    super::store::add(tx, printer.into(), actor.profile(), draft, Some(completion))
        .await
        .map_err(internal("record maintenance completion"))
}

async fn due(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Json<store::Due>)> {
    check_displayed_access(&headers, &actor)?;
    let due = store::due(&state.pool, &actor, today())
        .await
        .map_err(internal("read due maintenance counts"))?;
    super::super::access::confirm(&state, &headers, &actor).await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(due)))
}
