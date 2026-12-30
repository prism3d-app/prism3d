//! Browser timing, explicit activity and personal session management.

mod management;

use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;

use super::{origin, permissions, session};
use crate::app::AppState;
use crate::browser_sessions::{self, Mode, Window};
use crate::error::{ApiError, ApiResult, internal};

const SIGNED_OUT: ApiError = ApiError::Status(StatusCode::UNAUTHORIZED);
const FORBIDDEN: ApiError = ApiError::Status(StatusCode::FORBIDDEN);
const ACTION_HEADER: HeaderName = HeaderName::from_static("x-prism3d-session-action");
const EXTEND: &str = "stay-signed-in";

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/session/browser", get(status))
        .route("/api/session/browser/extend", post(extend))
        .route("/api/session/browsers", get(management::list))
        .route("/api/session/browsers/revoke", post(management::revoke))
}

async fn status(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Window>> {
    let session = session::checked_session(&state, &headers)
        .await
        .map_err(internal("read browser session"))?
        .ok_or(SIGNED_OUT)?;
    Ok(Json(session.window))
}

async fn extend(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Window>> {
    // The non-simple action header cannot be sent by a cross-site form.
    if !origin::same_origin(&state.public_url, &headers)
        || !origin::header_is(&headers, ACTION_HEADER, EXTEND)
    {
        return Err(FORBIDDEN);
    }
    Ok(Json(renew(&state, &headers).await?))
}

async fn renew(state: &AppState, headers: &HeaderMap) -> ApiResult<Window> {
    let secret = session::presented_secret(headers).ok_or(SIGNED_OUT)?;
    let mut tx = state.pool.begin().await.map_err(renew_failed)?;
    let caller = session::presented_for_secret(state, &secret, (&mut tx).into())
        .await
        .map_err(renew_failed)?
        .ok_or(SIGNED_OUT)?;
    if !permissions::hold_for_renewal(&mut tx, &caller)
        .await
        .map_err(renew_failed)?
    {
        return Err(SIGNED_OUT);
    }
    if caller.session.window.mode != Mode::Shared {
        return Err(FORBIDDEN);
    }
    let now = Utc::now();
    let updated =
        browser_sessions::extend_shared(&mut tx, caller.session.installation_id, &secret, now)
            .await
            .map_err(renew_failed)?
            .ok_or(SIGNED_OUT)?;
    tx.commit().await.map_err(renew_failed)?;
    Ok(updated)
}

fn renew_failed(error: sqlx::Error) -> ApiError {
    ApiError::internal("extend shared browser session", error)
}

#[cfg(test)]
mod tests;
