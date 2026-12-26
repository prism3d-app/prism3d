//! Resolve a panel's graph against the session that was watching the printer
//! when the read began. A replacement must never inherit a pending response.

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use serde::Deserialize;
use uuid::Uuid;

use super::{AppState, history, store};
use crate::{
    error::{ApiError, ApiResult, internal},
    permissions::Access,
};

#[derive(Deserialize)]
pub(super) struct HistoryQuery {
    /// A toolhead's label, `nozzle`, `bed`, `chamber`, or `fan:` and a fan's label.
    series: String,
    range: history::Range,
}

pub(super) async fn history(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Query(query): Query<HistoryQuery>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult {
    let revision = state
        .sessions
        .watched_revision(id)
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    let history = state.sessions.history();
    let (view, scope) = history
        .panel(&state.pool, id, revision, &query.series, query.range)
        .await?;

    // Do not serialize the graph query with polls. Only fence the final
    // checks against an edit, including a restart at the same address.
    let _gate = state.sessions.configuration().lock().await;
    if !store::session_is_current(&state.pool, id, revision)
        .await
        .map_err(internal("printer history binding"))?
        || !history
            .still_bound(&state.pool, id, revision, &query.series, scope)
            .await?
    {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    }
    if state
        .current(&headers)
        .await
        .map_err(internal("equipment access"))?
        != Some(actor)
    {
        return Err(ApiError::Status(StatusCode::UNAUTHORIZED));
    }
    if state.sessions.watched_revision(id) != Some(revision) {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    }
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(view)).into_response())
}

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;
