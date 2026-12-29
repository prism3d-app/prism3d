//! Who is calling: the session cookie, and whether the workshop lets them in.

use crate::ForwardedIdentity;
pub(super) use crate::cookie_headers::{
    LOGIN_COOKIE, SESSION_COOKIE, clear_session, named_cookie, set_login, set_session,
};
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::http::{HeaderMap, Method};
use axum::routing::get;
use uuid::Uuid;

use super::cookie::Session;
use super::cookie::Way;
use super::cookie::open_session;
use super::permissions;
use super::provider::configured;
use crate::app::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .merge(permissions::routes())
        .route("/api/session/profile", get(profile))
}

/// The private proxy replaces both identity headers from this GET decision.
async fn profile(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Result<(StatusCode, HeaderMap), StatusCode> {
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let identity = authorize(&state, &headers, Target::Profile).await?;
    Ok((StatusCode::NO_CONTENT, identity.headers()))
}

#[derive(Clone, Copy)]
pub enum Target {
    Inventory,
    FilamentClients,
    Profile,
}

/// Same admission decision for the bundled proxy and the local Filament router.
pub async fn authorize(
    state: &AppState,
    headers: &HeaderMap,
    target: Target,
) -> Result<ForwardedIdentity, StatusCode> {
    authorize_session(state, headers, target)
        .await
        .map(|(identity, _)| identity)
}

/// Return the exact session admitted by the Host along with the forwarded
/// identity. A downstream write fence must hold this evidence, not reopen the
/// transport cookie to manufacture a second copy.
///
/// # Errors
/// Returns 401 for a missing session, 403 for an ineligible grant, or 500 if
/// Host authority cannot be read.
pub async fn authorize_session(
    state: &AppState,
    headers: &HeaderMap,
    target: Target,
) -> Result<(ForwardedIdentity, Session), StatusCode> {
    let (session, access) = checked_access(state, headers)
        .await
        .map_err(unread("reading the caller's permissions"))?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok((admit_access(target, &access)?, session))
}

/// Apply the target's admission rule to a current grant verified by the Host.
///
/// # Errors
/// Returns 403 when the grant does not permit this target.
pub fn admit_access(
    target: Target,
    access: &permissions::Access,
) -> Result<ForwardedIdentity, StatusCode> {
    use permissions::Access;
    match (target, access) {
        (Target::FilamentClients, Access::User { .. }) => Err(StatusCode::FORBIDDEN),
        (Target::Inventory | Target::Profile, Access::User { profile, .. }) => {
            Ok(ForwardedIdentity::User(*profile))
        }
        (
            Target::Inventory | Target::Profile | Target::FilamentClients,
            Access::Admin { profile, .. },
        ) => Ok(ForwardedIdentity::Admin(*profile)),
    }
}

/// Only an active session admits a protected request.
pub async fn admitted(state: &AppState, headers: &HeaderMap) -> Result<bool, StatusCode> {
    checked_session(state, headers)
        .await
        .map(|session| session.is_some())
        .map_err(unread("checking the caller's session"))
}

/// For `map_err`: logs that `what` failed and answers 500.
fn unread<E: std::fmt::Display>(what: &'static str) -> impl FnOnce(E) -> StatusCode {
    move |error| {
        tracing::error!(%error, "{what} failed");
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

/// The caller's profile: its session's, while that profile exists and keeps the way in the session
/// used. Removing a profile or its passkey, or the provider from the deployment, ends its sessions.
pub async fn current_profile(state: &AppState, headers: &HeaderMap) -> Option<Uuid> {
    current_session(state, headers)
        .await
        .map(|session| session.profile_id)
}

/// The caller's session, while its profile exists and keeps the way in the session used.
pub async fn current_session(state: &AppState, headers: &HeaderMap) -> Option<Session> {
    checked_session(state, headers).await.ok().flatten()
}

/// Verify the exact sign-in credential and grant version behind the session.
/// A missing or revoked credential is signed out.
///
/// # Errors
/// Returns a storage failure rather than treating it as a missing session.
pub async fn checked_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<Session>, sqlx::Error> {
    Ok(checked_access(state, headers)
        .await?
        .map(|(session, _)| session))
}

pub(super) async fn checked_access(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<(Session, permissions::Access)>, sqlx::Error> {
    let Some(presented) = presented(state, headers) else {
        return Ok(None);
    };
    let access =
        permissions::read_bound_access(&state.pool, &presented.session, presented.issuer).await?;
    Ok(access.map(|access| (presented.session, access)))
}

/// Bind a cookie to the current deployment before checking its credential on
/// either a read snapshot or the caller's existing write transaction.
pub(super) struct PresentedSession<'a> {
    pub session: Session,
    pub issuer: Option<&'a str>,
}

pub(super) fn presented<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
) -> Option<PresentedSession<'a>> {
    let value = named_cookie(headers, SESSION_COOKIE)?;
    let session = open_session(&state.session_key, &value)?;
    let issuer = match session.way {
        Way::Linked { provider, .. } => Some(configured(&state.providers, provider)?.issuer()),
        Way::Passkey(_) => None,
    };
    Some(PresentedSession { session, issuer })
}
