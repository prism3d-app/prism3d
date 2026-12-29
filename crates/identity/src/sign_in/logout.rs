//! A browser may end its own session even if it has lost workshop access.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use chrono::Utc;

use crate::app::{AppState, see_other};
use crate::browser_sessions::{self, installation_id};
use crate::cookie_headers::clear_session;
use crate::error::{ApiError, ApiResult, internal};

use super::session::presented_secret;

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
    Ok(see_other(
        "/login?stay=1",
        Some(clear_session(&state.public_url)),
    ))
}

fn same_origin(public_url: &str, headers: &HeaderMap) -> bool {
    let Ok(expected) = url::Url::parse(public_url) else {
        return false;
    };
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(origin) = origins.next().and_then(|value| value.to_str().ok()) else {
        return false;
    };
    origins.next().is_none() && origin == expected.origin().ascii_serialization()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logout_requires_one_exact_browser_origin() {
        let public = "https://workshop.example:443";
        let mut headers = HeaderMap::new();
        assert!(!same_origin(public, &headers));
        headers.insert(
            header::ORIGIN,
            "https://other.workshop.example".parse().unwrap(),
        );
        assert!(!same_origin(public, &headers));
        headers.insert(header::ORIGIN, "https://workshop.example".parse().unwrap());
        assert!(same_origin(public, &headers));
        headers.append(header::ORIGIN, "https://workshop.example".parse().unwrap());
        assert!(!same_origin(public, &headers));
    }
}
