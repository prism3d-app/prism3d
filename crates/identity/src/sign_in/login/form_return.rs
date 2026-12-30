//! A cross-site provider POST can omit the workshop's SameSite=Lax session.
//! Finish enrollment on a top-level GET so a sign-in in another tab is visible.
use axum::extract::{Form, State};
use axum::http::{HeaderMap, header};
use axum::response::Response;

use super::{
    AppState, CallbackParams, LOGIN_COOKIE, finish, named_cookie, open_login_state, see_other,
};
use crate::cookie::{open_brief, seal_brief};
use crate::cookie_headers::{INVITE_RETURN_COOKIE, INVITE_RETURN_PATH, invite_return};

pub(super) async fn callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Form(params): Form<CallbackParams>,
) -> Response {
    let login = params
        .state
        .as_deref()
        .and_then(|value| open_login_state(&state.session_key, value));
    if let Some(login) = login
        && login.join.is_some_and(|join| !join.setup)
        && named_cookie(&headers, LOGIN_COOKIE).as_ref() == Some(&login.bind)
        && params.code.is_some()
    {
        // Never move provider credentials or the enrollment intent into a URL.
        // The original login deadline and single-use browser binding still apply.
        let sealed = seal_brief(&state.session_key, params);
        let cookie = invite_return(Some(&sealed), &state.public_url);
        if cookie.len() > 4096 {
            return see_other("/login?error=unavailable", None);
        }
        return see_other(INVITE_RETURN_PATH, Some(cookie));
    }
    finish(state, &headers, params).await
}

pub(super) async fn resume(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(params) = named_cookie(&headers, INVITE_RETURN_COOKIE)
        .and_then(|value| open_brief(&state.session_key, &value))
    else {
        return see_other("/login?error=denied", None);
    };
    let clear = invite_return(None, &state.public_url);
    let mut response = finish(state, &headers, params).await;
    response.headers_mut().append(
        header::SET_COOKIE,
        clear.parse().expect("fixed cookie deletion"),
    );
    response
}
