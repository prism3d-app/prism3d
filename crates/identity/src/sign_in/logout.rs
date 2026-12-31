//! A browser may end its own session even if it has lost workshop access.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::Utc;

use crate::app::{AppState, see_other};
use crate::browser_sessions::{self, installation_id};
use crate::cookie_headers::clear_session;
use crate::error::{ApiError, ApiResult, internal};

use super::{
    origin::{header_is, same_origin},
    session::presented_secret,
};

pub(super) async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if let Some(secret) = presented_secret(&headers) {
        if !same_origin(&state.public_url, &headers) {
            return Err(ApiError::Status(StatusCode::FORBIDDEN));
        }
        let mut tx = state
            .pool
            .begin()
            .await
            .map_err(internal("begin sign-out"))?;
        browser_sessions::revoke_cookie(
            &mut tx,
            installation_id(&state.session_key),
            &secret,
            Utc::now(),
        )
        .await
        .map_err(internal("end browser session"))?;
        tx.commit().await.map_err(internal("commit sign-out"))?;
    }
    let cookie = clear_session(&state.public_url);
    if header_is(&headers, header::ACCEPT, "application/json") {
        return Ok((StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response());
    }
    Ok(see_other("/login?stay=1", Some(cookie)))
}
