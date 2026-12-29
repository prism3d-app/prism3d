//! A workshop record, independent of printer sessions and device state.
mod calendar;
mod meter;
pub(super) mod recommendations;
mod store;
#[cfg(test)]
mod tests;

use axum::extract::{DefaultBodyLimit, Extension, Path, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{Datelike, NaiveDate};
use prism3d_contracts::machines::MachineId;
use serde::Deserialize;
use uuid::Uuid;

use crate::app::AppState;
use crate::database::Transaction;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::{Access, Action, GrantHold};

use super::parts;
use store::{EntryId, Log};

const LOG: &str = "/api/printers/maintenance";
const PRINTER_LOG: &str = "/api/printers/{id}/maintenance";
const ENTRY: &str = "/api/printers/{id}/maintenance/{entry}";
const IF_ACCESS: &str = "x-prism3d-if-maintenance-access";
const WORK_LIMIT: usize = 200;
const PART_LIMIT: usize = 120;
const NOTE_LIMIT: usize = 2_000;
// Even escaped JSON fits; do not accept large request bodies for a short log entry.
const BODY_LIMIT_BYTES: usize = 32 * 1024;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(LOG, get(list))
        .route(PRINTER_LOG, axum::routing::post(add))
        .route(ENTRY, put(correct).delete(remove))
        .route(meter::ROUTE, put(meter::correct))
        .route(recommendations::ROUTE, put(recommendations::set_enabled))
        .merge(calendar::routes())
        .layer(DefaultBodyLimit::max(BODY_LIMIT_BYTES))
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    calendar::user_route(method, route)
        || matches!(
            (method, route),
            (&Method::GET | &Method::HEAD, LOG)
                | (&Method::POST, PRINTER_LOG)
                | (&Method::PUT | &Method::DELETE, ENTRY)
        )
}

async fn list(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Json<Log>)> {
    check_displayed_access(&headers, &actor)?;
    let log = store::list(&state.pool, &actor)
        .await
        .map_err(internal("read printer maintenance log"))?;
    super::access::confirm(&state, &headers, &actor).await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(log)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    work: String,
    performed_on: NaiveDate,
    part: Option<String>,
    note: Option<String>,
    stock_part_id: Option<Uuid>,
}

impl Draft {
    fn validate(mut self) -> ApiResult<Self> {
        self.work = checked_text(Some(self.work), WORK_LIMIT, "maintenance_work")?.ok_or(
            ApiError::CodedRefusal {
                code: "maintenance_work",
                reason: "Enter what was done.",
            },
        )?;
        self.part = checked_text(self.part, PART_LIMIT, "maintenance_part")?;
        self.note = checked_text(self.note, NOTE_LIMIT, "maintenance_note")?;
        if !(1..=9999).contains(&self.performed_on.year()) {
            return Err(ApiError::CodedRefusal {
                code: "maintenance_date",
                reason: "Enter a valid date.",
            });
        }
        Ok(self)
    }
}

fn checked_text(
    value: Option<String>,
    limit: usize,
    code: &'static str,
) -> ApiResult<Option<String>> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| {
            if text.chars().count() > limit || text.contains('\0') {
                return Err(ApiError::CodedRefusal {
                    code,
                    reason: "Enter text within the field limit.",
                });
            }
            Ok(text.to_owned())
        })
        .transpose()
}

async fn add(
    State(state): State<AppState>,
    Path(printer): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Draft>, axum::extract::rejection::JsonRejection>,
) -> ApiResult<StatusCode> {
    let draft = body.map_err(unread_body)?.0.validate()?;
    if draft.stock_part_id.is_some() {
        return Err(part_requires_task());
    }
    let printer = printer.into();
    let (mut tx, actor, _grant) = log_write(&state, &headers, printer, false).await?;
    store::add(&mut tx, printer, actor.profile(), draft, None)
        .await
        .map_err(internal("add printer maintenance entry"))?;
    commit(tx, &state, printer, StatusCode::CREATED).await
}

async fn correct(
    State(state): State<AppState>,
    Path((printer, entry)): Path<(Uuid, EntryId)>,
    headers: HeaderMap,
    body: Result<Json<Draft>, axum::extract::rejection::JsonRejection>,
) -> ApiResult<StatusCode> {
    let draft = body.map_err(unread_body)?.0.validate()?;
    let printer = printer.into();
    let (mut tx, actor, _grant) =
        log_write(&state, &headers, printer, draft.stock_part_id.is_some()).await?;
    meter::lock(&mut tx, printer.into()).await?;
    let saved = store::require_editor(&mut tx, printer, entry, &actor).await?;
    let progress = corrected_progress(
        &mut tx,
        printer,
        saved.task_id,
        saved.performed_on,
        draft.performed_on,
    )
    .await?;
    let part_used = record_part_use(&mut tx, draft.stock_part_id, &saved, &actor).await?;
    store::correct(&mut tx, entry, draft, progress, part_used)
        .await
        .map_err(internal("correct printer maintenance entry"))?;
    commit(tx, &state, printer, StatusCode::NO_CONTENT).await
}

fn part_requires_task() -> ApiError {
    ApiError::CodedRefusal {
        code: "maintenance_part_requires_task",
        reason: "Record stock use on a completed task.",
    }
}

async fn record_part_use(
    tx: &mut Transaction<'_>,
    part: Option<Uuid>,
    saved: &store::LockedEntry,
    actor: &Access,
) -> ApiResult<Option<parts::PartUse>> {
    let Some(part) = part else { return Ok(None) };
    if let Some(recorded) = &saved.part_used {
        if recorded.part_id == part {
            return Ok(None);
        }
        return Err(ApiError::CodedRefusal {
            code: "maintenance_part_already_recorded",
            reason: "A part was already recorded for this completion. Reload to see it.",
        });
    }
    if saved.task_id.is_none() {
        return Err(part_requires_task());
    }
    parts::record_use(tx, part, actor.profile().into())
        .await
        .map(Some)
}

async fn corrected_progress(
    tx: &mut Transaction<'_>,
    printer: MachineId,
    task: Option<Uuid>,
    previous_date: NaiveDate,
    date: NaiveDate,
) -> ApiResult<store::ProgressChange> {
    if task.is_some() {
        calendar::performed_date(date, calendar::today())?;
        if date != previous_date {
            let progress = meter::completion(tx, printer.into(), date).await?;
            return Ok(store::ProgressChange::Replace(progress));
        }
    }
    Ok(store::ProgressChange::Unchanged)
}

async fn remove(
    State(state): State<AppState>,
    Path((printer, entry)): Path<(Uuid, EntryId)>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let printer = printer.into();
    // Removing an entry may return stock; hold both grants before opening the transaction.
    let (mut tx, actor, _grant) = log_write(&state, &headers, printer, true).await?;
    let saved = store::require_editor(&mut tx, printer, entry, &actor).await?;
    if let Some(part) = saved.part_used {
        parts::restore_use(&mut tx, part, actor.profile().into()).await?;
    }
    store::remove(&mut tx, entry)
        .await
        .map_err(internal("remove printer maintenance entry"))?;
    commit(tx, &state, printer, StatusCode::NO_CONTENT).await
}

async fn log_write(
    state: &AppState,
    headers: &HeaderMap,
    printer: MachineId,
    stock: bool,
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    // Assign uses the saved printer grant without assuming the machine is idle or online.
    let assign = Action::Assign { machine: printer };
    let actions: &[Action] = if stock {
        &[assign, Action::MaintainInventory]
    } else {
        &[assign]
    };
    write_actions(state, headers, printer, actions).await
}

async fn write(
    state: &AppState,
    headers: &HeaderMap,
    printer: MachineId,
    action: Action,
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    write_actions(state, headers, printer, &[action]).await
}

async fn write_actions(
    state: &AppState,
    headers: &HeaderMap,
    printer: MachineId,
    actions: &[Action],
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    let (mut tx, actor, grant) = write_transaction(state, headers, actions).await?;
    store::lock_printer(&mut tx, printer).await?;
    Ok((tx, actor, grant))
}

async fn begin_write(
    state: &AppState,
    headers: &HeaderMap,
    action: Action,
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    write_transaction(state, headers, &[action]).await
}

async fn write_transaction(
    state: &AppState,
    headers: &HeaderMap,
    actions: &[Action],
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    let session = state.current_session(headers).await?;
    let (actor, grant) = session
        .authority
        .hold(&session.caller, actions)
        .await
        .map_err(internal("authorize printer maintenance"))?
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))?;
    check_displayed_access(headers, &actor)?;
    let tx = state
        .pool
        .begin_read_committed()
        .await
        .map_err(internal("begin printer maintenance change"))?;
    Ok((tx, actor, grant))
}

fn check_displayed_access(headers: &HeaderMap, actor: &Access) -> ApiResult<()> {
    let expected = format!("{}:{}", Uuid::from(actor.profile()), actor.version());
    let mut preconditions = headers.get_all(IF_ACCESS).iter();
    if preconditions.next().and_then(|value| value.to_str().ok()) != Some(expected.as_str())
        || preconditions.next().is_some()
    {
        return Err(ApiError::CodedConflict {
            code: "maintenance_access_changed",
            reason: "Reload Maintenance before changing the log.",
        });
    }
    Ok(())
}

async fn commit(
    tx: Transaction<'_>,
    state: &AppState,
    printer: MachineId,
    status: StatusCode,
) -> ApiResult<StatusCode> {
    tx.commit()
        .await
        .map_err(internal("commit printer maintenance change"))?;
    state.changes.invalidate_maintenance(printer.into());
    Ok(status)
}
