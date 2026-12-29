//! Who is calling: the session cookie, and whether the workshop lets them in.

use crate::ForwardedIdentity;
pub(super) use crate::cookie_headers::{
    LOGIN_COOKIE, SESSION_COOKIE, named_cookie, set_login, set_session,
};
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::http::{HeaderMap, Method};
use axum::routing::get;
use chrono::Utc;
use prism3d_host_db::{Read, Transaction};
use uuid::Uuid;

use super::cookie::Session;
use super::cookie::Way;
use super::permissions;
use super::provider::configured;
use crate::app::AppState;
use crate::browser_sessions::{self, IssueError, Issued, Mode, Proof, Secret, installation_id};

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
    let Some(presented) = presented(state, headers, (&state.pool).into()).await? else {
        return Ok(None);
    };
    let access =
        permissions::read_bound_access(&state.pool, &presented.session, presented.issuer).await?;
    Ok(access.map(|access| (presented.session, access)))
}

/// Bind a cookie to the current deployment before checking its credential on
/// either a read snapshot or the caller's existing write transaction.
pub(crate) struct PresentedSession<'a> {
    pub session: Session,
    pub issuer: Option<&'a str>,
}

pub(crate) async fn presented<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    db: Read<'_, '_>,
) -> sqlx::Result<Option<PresentedSession<'a>>> {
    let Some(secret) = presented_secret(headers) else {
        return Ok(None);
    };
    presented_for_secret(state, &secret, db).await
}

pub(super) async fn presented_for_secret<'a>(
    state: &'a AppState,
    secret: &Secret,
    db: Read<'_, '_>,
) -> sqlx::Result<Option<PresentedSession<'a>>> {
    let installation = installation_id(&state.session_key);
    let Some(record) = browser_sessions::current(db, installation, secret, Utc::now()).await?
    else {
        return Ok(None);
    };
    let session = Session::from_record(installation, record);
    let issuer = match session.way {
        Way::Linked { provider, .. } => {
            let Some(provider) = configured(&state.providers, provider) else {
                return Ok(None);
            };
            Some(provider.issuer())
        }
        Way::Hosted { registration, .. } => {
            let Some(issuer) = state
                .hosted_approvals
                .as_ref()
                .and_then(|trust| trust.issuer_for(registration, &state.public_url))
            else {
                return Ok(None);
            };
            Some(issuer)
        }
        Way::Passkey(_) => None,
    };
    Ok(Some(PresentedSession { session, issuer }))
}

pub(super) fn presented_secret(headers: &HeaderMap) -> Option<Secret> {
    Secret::from_cookie(&named_cookie(headers, SESSION_COOKIE)?)
}

pub(super) async fn issue(
    state: &AppState,
    headers: &HeaderMap,
    tx: &mut Transaction<'_>,
    way: Way,
    profile_id: Uuid,
    access_version: i64,
) -> Result<Issued, IssueError> {
    let now = Utc::now();
    let installation = installation_id(&state.session_key);
    issue_browser(
        headers,
        tx,
        Proof {
            installation_id: installation,
            profile_id,
            access_version,
            way,
            // A provider callback can succeed with ambient SSO. It does not
            // prove a fresh, interactive authentication.
            direct_proof_at: matches!(way, Way::Passkey(_)).then_some(now),
        },
        // Keep the release's existing remembered-cookie behavior until the
        // browser mode selection is available on the sign-in screen.
        Mode::Personal,
        now,
    )
    .await
}

pub(crate) async fn issue_browser(
    headers: &HeaderMap,
    tx: &mut Transaction<'_>,
    proof: Proof,
    mode: Mode,
    now: chrono::DateTime<Utc>,
) -> Result<Issued, IssueError> {
    let installation = proof.installation_id;
    let issued = browser_sessions::issue(tx, proof, mode, now).await?;
    if let Some(previous) = presented_secret(headers) {
        browser_sessions::revoke_cookie(tx, installation, &previous, now).await?;
    }
    Ok(issued)
}
