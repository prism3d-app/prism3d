//! Hours are read from the Machines evidence store, never from a printer request.

use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::database::Transaction;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::Action;
use crate::printers::hours::{HoursError, HoursReading, HoursSource, HoursStore};

pub(super) const ROUTE: &str = "/api/printers/{id}/maintenance-hours";

#[derive(Default, Serialize)]
pub(super) struct View {
    seconds: Option<i64>,
    source: Source,
    partial: bool,
    resettable: bool,
    reported_seconds: Option<i64>,
    reported_at: Option<DateTime<Utc>>,
    baseline_seconds: Option<i64>,
    baseline_at: Option<DateTime<Utc>>,
    baseline_by: Option<Uuid>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum Source {
    #[default]
    Unavailable,
    Reported,
    Observed,
    Manual,
}

impl From<&HoursReading> for View {
    fn from(reading: &HoursReading) -> Self {
        let source = match reading.source {
            HoursSource::Unknown => Source::Unavailable,
            HoursSource::Reported => Source::Reported,
            HoursSource::Observed => Source::Observed,
            HoursSource::Manual | HoursSource::Corrected => Source::Manual,
        };
        Self {
            seconds: reading.seconds,
            source,
            partial: reading.partial,
            resettable: reading.resettable,
            reported_seconds: reading.reported_seconds,
            reported_at: reading.reported_at,
            baseline_seconds: reading.baseline_seconds,
            baseline_at: reading.baseline_at,
            baseline_by: reading.baseline_by,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "source", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Correction {
    Manual { seconds: i64 },
    Reported,
}

pub(super) async fn correct(
    State(state): State<AppState>,
    Path(printer): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Correction>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let correction = body.map_err(unread_body)?.0;
    let (mut tx, actor, _grant) =
        super::write(&state, &headers, printer.into(), Action::Administer).await?;
    match correction {
        Correction::Manual { seconds } => {
            HoursStore::set_total(&mut tx, printer, seconds, actor.profile().into()).await
        }
        Correction::Reported => HoursStore::use_reported(&mut tx, printer).await,
    }
    .map_err(correction_error)?;
    super::commit(tx, &state, printer.into(), StatusCode::NO_CONTENT).await
}

fn correction_error(source: HoursError) -> ApiError {
    match source {
        HoursError::InvalidSeconds => ApiError::CodedRefusal {
            code: "maintenance_hours_value",
            reason: "Enter a valid nonnegative number of print hours.",
        },
        HoursError::NoReportedTotal => ApiError::CodedRefusal {
            code: "maintenance_hours_unreported",
            reason: "This printer has not reported a total.",
        },
        HoursError::Database(source) => internal("correct printer print hours")(source),
    }
}

pub(super) async fn lock(tx: &mut Transaction<'_>, printer: Uuid) -> ApiResult<()> {
    HoursStore::lock(tx, printer)
        .await
        .map_err(internal("lock print hours for maintenance"))
}

pub(super) async fn task_start(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    requires_hours: bool,
) -> ApiResult<Option<i64>> {
    lock(tx, printer).await?;
    let progress = current(tx, printer).await?;
    if requires_hours && progress.is_none() {
        return Err(hours_required());
    }
    Ok(progress)
}

pub(super) fn hours_required() -> ApiError {
    ApiError::CodedRefusal {
        code: "maintenance_hours_required",
        reason: "Enter starting print hours before adding a print-hour schedule.",
    }
}

async fn current(tx: &mut Transaction<'_>, printer: Uuid) -> ApiResult<Option<i64>> {
    HoursStore::current(&mut *tx, printer)
        .await
        .map(|reading| reading.progress_seconds)
        .map_err(internal("read current print hours"))
}

pub(super) async fn completion(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    performed_on: NaiveDate,
) -> ApiResult<Option<i64>> {
    if performed_on == super::calendar::today() {
        return current(tx, printer).await;
    }
    // A date without a time counts through the end of that UTC day. Do not
    // turn an unobserved interval crossing that date into a known baseline.
    let Some(at) = performed_on.and_hms_micro_opt(23, 59, 59, 999_999) else {
        return Ok(None);
    };
    HoursStore::as_of(&mut *tx, printer, at.and_utc())
        .await
        .map(|reading| reading.progress_seconds)
        .map_err(internal("read historical print hours"))
}
