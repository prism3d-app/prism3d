//! Browser reads are distinct from the scoped public API and Spoolman.
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use filament::spool_code::SpoolCode;

use super::load;
use crate::{AppState, Failure};

pub async fn one(
    State(state): State<AppState>,
    Path(code): Path<SpoolCode>,
) -> Result<Response, Failure> {
    state.reconcile_prints().await?;
    let Some(spool) = load(&state, &code).await? else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    Ok(Json(spool).into_response())
}
