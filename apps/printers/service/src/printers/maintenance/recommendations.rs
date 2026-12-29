//! Published defaults become ordinary tasks once, with a retained source and deletion marker.
mod catalog;
mod store;

use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::Action;

use super::{begin_write, calendar::schedule::Count, commit};

pub(in crate::printers) use store::seed;
pub(crate) use store::seed_existing;
pub(super) use store::{SOURCE_COLUMNS, TABLE, current_model, paused};

pub(super) const ROUTE: &str = "/api/printers/{id}/maintenance-recommendations";
pub(super) const ENABLED: &str = "maintenance_recommendations_enabled";

#[derive(Serialize)]
pub(super) struct Availability {
    enabled: bool,
    needs_hours: bool,
}

pub(super) fn availability(
    model: Option<&str>,
    enabled: bool,
    needs_hours: bool,
) -> Option<Availability> {
    model
        .filter(|model| !catalog::for_model(model).is_empty())
        .map(|_| Availability {
            enabled,
            needs_hours,
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Preference {
    enabled: bool,
}

pub(super) async fn set_enabled(
    State(state): State<AppState>,
    Path(printer): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Preference>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let Json(preference) = body.map_err(unread_body)?;
    let (mut tx, _, _grant) = begin_write(&state, &headers, Action::Administer).await?;
    if !store::set_enabled(&mut tx, printer, preference.enabled)
        .await
        .map_err(internal("change recommended maintenance preference"))?
    {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    }
    commit(tx, &state, printer.into(), StatusCode::NO_CONTENT).await
}

#[derive(sqlx::FromRow)]
pub(super) struct StoredSource {
    maker: Option<String>,
    source_url: Option<String>,
    minimum: Option<i32>,
    maximum: Option<i32>,
    unit: Option<String>,
    recommendation_paused: bool,
}

#[derive(Serialize)]
pub(super) struct Source {
    maker: String,
    source_url: String,
    min: i32,
    max: i32,
    unit: String,
    uses_default: bool,
    paused: bool,
}

impl Source {
    pub(super) fn paused(&self) -> bool {
        self.paused
    }
}

impl StoredSource {
    pub(super) fn source(
        &self,
        calendar: Option<Count>,
        calendar_unit: Option<&str>,
        hours: Option<Count>,
    ) -> Option<Source> {
        let (min, max, unit) = (self.minimum?, self.maximum?, self.unit.as_ref()?);
        let midpoint = Some(Count::midpoint(min, max));
        let uses_default = if unit == "hours" {
            hours == midpoint && calendar.is_none()
        } else {
            calendar == midpoint && calendar_unit == Some(unit.as_str()) && hours.is_none()
        };
        Some(Source {
            maker: self.maker.clone()?,
            source_url: self.source_url.clone()?,
            min,
            max,
            unit: unit.clone(),
            uses_default,
            paused: self.recommendation_paused,
        })
    }
}
