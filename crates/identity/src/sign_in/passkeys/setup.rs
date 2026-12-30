//! Configured providers confirm an identity, not a first Admin session.
//! Keep that confirmation separate from the single-use WebAuthn challenge
//! so a cancelled prompt can retry without extending the provider proof.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    Ceremony, Made, MadeBody, failed, made, refused, registering, signed_in, with_cookies,
};
use crate::app::{AppState, see_other};
use crate::browser_sessions::{IssueError, Issued};
use crate::cookie::{Join, open_brief_with_expiry, safe_next, seal_brief};
use crate::cookie_headers::{SETUP_COOKIE, named_cookie, setup_cookie};
use crate::profiles::{self, Admission, Arrival};
use crate::sign_in::{
    Provider, origin::same_origin, provider::configured, relying_party::available,
};

#[derive(Serialize, Deserialize)]
struct Confirmation {
    id: Uuid,
    profile: Uuid,
    code: Uuid,
    name: String,
    provider: Uuid,
    issuer: String,
    subject: String,
    origin: String,
}

pub(in crate::sign_in) async fn confirmed(
    state: &AppState,
    join: &Join,
    provider: &Provider,
    subject: String,
    next: &str,
) -> Result<Response, &'static str> {
    if !profiles::current_setup(&state.pool, join.code)
        .await
        .map_err(|_database| "unavailable")?
    {
        return Err("code");
    }
    let pending = Confirmation {
        id: Uuid::new_v4(),
        profile: Uuid::new_v4(),
        code: join.code,
        name: join.name.clone(),
        provider: provider.id,
        issuer: provider.issuer().to_owned(),
        subject,
        origin: state.public_url.clone(),
    };
    // Only a non-secret correlation ID reaches the address bar. A second
    // setup in this browser replaces the proof, never the first tab's intent.
    let location = format!(
        "/login?setup={}&next={}",
        pending.id,
        urlencoding::encode(&safe_next(Some(next)))
    );
    let sealed = seal_brief(&state.session_key, pending);
    let cookie = setup_cookie(Some(&sealed), &state.public_url);
    if cookie.len() > 4096 {
        return Err("unavailable");
    }
    Ok(see_other(&location, Some(cookie)))
}

fn stale() -> Response {
    refused(StatusCode::CONFLICT, "code")
}

struct Proof<'a> {
    pending: Confirmation,
    provider: &'a Provider,
    expires: u64,
}

fn proof<'a>(state: &'a AppState, headers: &HeaderMap) -> Result<Proof<'a>, Response> {
    if !same_origin(&state.public_url, headers) {
        return Err(refused(StatusCode::FORBIDDEN, "denied"));
    }
    let cookie = named_cookie(headers, SETUP_COOKIE).ok_or_else(stale)?;
    let (pending, expires) =
        open_brief_with_expiry::<Confirmation>(&state.session_key, &cookie).ok_or_else(stale)?;
    if pending.origin != state.public_url {
        return Err(stale());
    }
    let provider = configured(&state.providers, pending.provider)
        .filter(|provider| provider.issuer() == pending.issuer)
        .ok_or_else(stale)?;
    Ok(Proof {
        pending,
        provider,
        expires,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    setup: Uuid,
}

pub(super) async fn options(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Result<Response, Response> {
    let pending = proof(&state, &headers)?.pending;
    if request.setup != pending.id
        || !profiles::current_setup(&state.pool, pending.code)
            .await
            .map_err(|error| failed("setup verification", &error))?
    {
        return Err(stale());
    }
    let party = available(&state)?;
    Ok(registering(
        &state,
        &party,
        pending.profile,
        &pending.name,
        None,
        |registration| Ceremony::ProviderSetup {
            setup: pending.id,
            registration,
        },
    ))
}

pub(super) async fn complete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<MadeBody>,
) -> Result<Response, Response> {
    let proof = proof(&state, &headers)?;
    let made = made(&state, &headers, body, |ceremony| match ceremony {
        Ceremony::ProviderSetup { setup, .. } if setup == proof.pending.id => Some(proof),
        _ => None,
    })
    .await?;
    let issued = save(&state, &headers, made)
        .await
        .map_err(|error| failed("configured provider setup", &error))?
        .ok_or_else(stale)?;
    Ok(with_cookies(
        signed_in(&state, &issued),
        &[setup_cookie(None, &state.public_url)],
    ))
}

async fn save(
    state: &AppState,
    headers: &HeaderMap,
    made: Made<Proof<'_>>,
) -> Result<Option<Issued>, IssueError> {
    let Proof {
        pending,
        provider,
        expires,
    } = &made.asked;
    let arrival = Arrival {
        issuer: provider.issuer(),
        subject: &pending.subject,
        provider_name: &provider.name,
        code: Some(pending.code),
        name: &pending.name,
    };
    let mut tx = state.pool.begin().await?;
    let Admission::Joined(profile) =
        profiles::admit_provider(&mut tx, &arrival, Some(pending.profile)).await?
    else {
        return Ok(None);
    };
    super::commit_registration(state, headers, tx, profile, &made, Some(*expires)).await
}

#[cfg(test)]
mod tests;
