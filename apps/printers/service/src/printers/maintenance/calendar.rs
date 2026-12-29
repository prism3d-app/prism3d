//! A schedule is a date computed from the log, not a second record of completed work.
mod store;

use axum::Json;
use axum::Router;
use axum::extract::{Extension, Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::routing::{post, put};
use chrono::{Datelike, Days, Months, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::{Access, Action};

use super::{Draft, PART_LIMIT, WORK_LIMIT, check_displayed_access, checked_text, commit, write};

pub(super) use store::{ScheduledTask, tasks};

const TASKS: &str = "/api/printers/{id}/maintenance-tasks";
const TASK: &str = "/api/printers/{id}/maintenance-tasks/{task}";
const COMPLETE: &str = "/api/printers/{id}/maintenance-tasks/{task}/complete";
const DUE: &str = "/api/printers/maintenance-due";
const MAX_INTERVAL: i32 = 999;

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

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Unit {
    Days,
    Weeks,
    Months,
    Years,
}

impl Unit {
    fn name(self) -> &'static str {
        match self {
            Self::Days => "days",
            Self::Weeks => "weeks",
            Self::Months => "months",
            Self::Years => "years",
        }
    }

    fn after(self, baseline: NaiveDate, count: i32) -> Option<NaiveDate> {
        let count = u32::try_from(count).ok()?;
        match self {
            Self::Days => baseline.checked_add_days(Days::new(count.into())),
            Self::Weeks => baseline.checked_add_days(Days::new(u64::from(count) * 7)),
            Self::Months => baseline.checked_add_months(Months::new(count)),
            Self::Years => baseline.checked_add_months(Months::new(count.checked_mul(12)?)),
        }
        .filter(|date| date.year() <= 9999)
    }
}

impl TryFrom<String> for Unit {
    type Error = std::io::Error;

    fn try_from(unit: String) -> Result<Self, Self::Error> {
        match unit.as_str() {
            "days" => Ok(Self::Days),
            "weeks" => Ok(Self::Weeks),
            "months" => Ok(Self::Months),
            "years" => Ok(Self::Years),
            _ => Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unknown calendar interval",
            )),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskDraft {
    work: String,
    part: Option<String>,
    interval_count: i32,
    interval_unit: Unit,
}

impl TaskDraft {
    fn validate(mut self) -> ApiResult<Self> {
        self.work = checked_text(Some(self.work), WORK_LIMIT, "maintenance_work")?.ok_or(
            ApiError::CodedRefusal {
                code: "maintenance_work",
                reason: "Enter a task name.",
            },
        )?;
        self.part = checked_text(self.part, PART_LIMIT, "maintenance_part")?;
        if !(1..=MAX_INTERVAL).contains(&self.interval_count) {
            return Err(ApiError::CodedRefusal {
                code: "maintenance_interval",
                reason: "Enter a whole interval from 1 to 999.",
            });
        }
        Ok(self)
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
    store::insert(&mut tx, printer, id, date, &task)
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
    store::edit(&mut tx, printer, task, draft, enabled).await?;
    commit(tx, &state, printer.into(), StatusCode::NO_CONTENT).await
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
    };
    super::store::add(tx, printer.into(), actor.profile(), draft, Some(task))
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

#[cfg(test)]
mod tests {
    use super::Unit;

    #[test]
    fn calendar_intervals_use_days_and_clamp_to_the_last_day_of_the_target_month() {
        for (unit, count, baseline, expected) in [
            (Unit::Days, 1, "2024-02-28", "2024-02-29"),
            (Unit::Weeks, 1, "2024-02-26", "2024-03-04"),
            (Unit::Months, 1, "2024-01-31", "2024-02-29"),
            (Unit::Months, 1, "2025-01-31", "2025-02-28"),
            (Unit::Months, 2, "2024-01-31", "2024-03-31"),
            (Unit::Years, 1, "2024-02-29", "2025-02-28"),
        ] {
            assert_eq!(
                unit.after(baseline.parse().unwrap(), count),
                Some(expected.parse().unwrap())
            );
        }
    }
}
