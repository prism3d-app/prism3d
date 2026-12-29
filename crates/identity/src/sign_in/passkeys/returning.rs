//! Return with the Workshop's local passkey, independent of any broker.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::Utc;
use serde::Deserialize;
use uuid::Uuid;
use webauthn_rs::prelude::{AuthenticationResult, PublicKeyCredential};

use super::{Ceremony, begun, ceremony, failed, refused, signed_in};
use crate::app::AppState;
use crate::browser_sessions::{IssueError, Issued, Mode, Proof, installation_id};
use crate::cookie::Way;
use crate::sign_in::{passkey_store, relying_party::relying_party, session};

#[derive(Deserialize)]
pub(super) struct Options {
    remember: Option<bool>,
}

pub(super) async fn options(
    State(state): State<AppState>,
    body: Option<Json<Options>>,
) -> Response {
    let Some(party) = relying_party(&state) else {
        return refused(StatusCode::NOT_FOUND, "unavailable");
    };
    let remember = body
        .and_then(|Json(body)| body.remember)
        .unwrap_or_else(|| state.hosted_approvals.is_none());
    let mode = if remember {
        Mode::Personal
    } else {
        Mode::Shared
    };
    match party.start_discoverable_authentication() {
        Ok((options, authentication)) => begun(
            &state,
            &Ceremony::SignIn {
                authentication,
                mode,
            },
            Json(options),
        ),
        Err(error) => failed("passkey sign-in options", &error),
    }
}

pub(super) async fn sign_in(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(credential): Json<PublicKeyCredential>,
) -> Response {
    let Some(party) = relying_party(&state) else {
        return refused(StatusCode::NOT_FOUND, "unavailable");
    };
    let Some(Ceremony::SignIn {
        authentication,
        mode,
    }) = ceremony(&state, &headers).await
    else {
        return refused(StatusCode::FORBIDDEN, "denied");
    };
    let Ok((profile, credential_id)) = party.identify_discoverable_authentication(&credential)
    else {
        return refused(StatusCode::FORBIDDEN, "denied");
    };
    let stored = match passkey_store::by_credential(&state.pool, credential_id).await {
        Ok(Some(stored)) if stored.profile == profile => stored,
        Ok(_) => return refused(StatusCode::FORBIDDEN, "unknown"),
        Err(error) => return failed("passkey lookup", &error),
    };
    let Ok(result) =
        party.finish_discoverable_authentication_v2(&credential, authentication, &stored.passkey)
    else {
        return refused(StatusCode::FORBIDDEN, "denied");
    };
    match issue_after_use(&state, &headers, stored.id, profile, &result, mode).await {
        Ok(Some(issued)) => signed_in(&state, &issued),
        Ok(None) => refused(StatusCode::FORBIDDEN, "denied"),
        Err(error) => failed("passkey use", &error),
    }
}

async fn issue_after_use(
    state: &AppState,
    headers: &HeaderMap,
    id: Uuid,
    profile: Uuid,
    result: &AuthenticationResult,
    mode: Mode,
) -> Result<Option<Issued>, IssueError> {
    let mut change = state.pool.begin().await?;
    let Some(version) = passkey_store::used(&mut change, id, profile, result).await? else {
        return Ok(None);
    };
    let now = Utc::now();
    let issued = session::issue_browser(
        headers,
        &mut change,
        Proof {
            installation_id: installation_id(&state.session_key),
            profile_id: profile,
            access_version: version,
            way: Way::Passkey(id),
            direct_proof_at: Some(now),
        },
        mode,
        now,
    )
    .await?;
    change.commit().await?;
    Ok(Some(issued))
}
