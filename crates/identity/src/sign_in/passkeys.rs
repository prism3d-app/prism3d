//! Signing in with a passkey, and making one with a setup or invite code (ADR 0004). Each ceremony
//! is two requests: the first sends the browser its options and seals what the second needs in a
//! short cookie, and the second checks what the browser's passkey signed. These routes are open,
//! because they are how a caller gets a session.

mod returning;
pub(super) mod setup;

use crate::browser_sessions::{IssueError, Issued, Mode};
use crate::cookie_headers::{CEREMONY_COOKIE, ceremony_cookie};
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::http::HeaderValue;
use axum::http::StatusCode;
use axum::http::header;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::post;
use serde::Deserialize;
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;
use webauthn_rs::Webauthn;
use webauthn_rs::prelude::CredentialID;
use webauthn_rs::prelude::DiscoverableAuthentication;
use webauthn_rs::prelude::Passkey;
use webauthn_rs::prelude::PasskeyRegistration;
use webauthn_rs::prelude::RegisterPublicKeyCredential;
use webauthn_rs::prelude::WebauthnResult;

use super::cookie::Way;
use super::cookie::open_brief;
use super::cookie::seal_brief;
use super::passkey_store;
use super::profiles;
use super::provider::consume_login_state;
use super::relying_party::available;
use super::session::{self, named_cookie, set_session};
use crate::app::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/login/passkey/options", post(returning::options))
        .route("/login/passkey", post(returning::sign_in))
        .route("/login/passkey/join/options", post(join_options))
        .route("/login/passkey/join", post(join))
        .route("/login/passkey/setup/options", post(setup::options))
        .route("/login/passkey/setup", post(setup::complete))
        .route(
            "/login/passkey/add/options",
            post(super::passkey_codes::add_options),
        )
        .route("/login/passkey/add", post(super::passkey_codes::add))
}

/// What the second request of a ceremony needs from the first.
#[derive(Serialize, Deserialize)]
pub(super) enum Ceremony {
    SignIn {
        authentication: DiscoverableAuthentication,
        mode: Mode,
    },
    Join {
        code: Uuid,
        name: String,
        profile: Uuid,
        registration: PasskeyRegistration,
    },
    ProviderSetup {
        setup: Uuid,
        registration: PasskeyRegistration,
    },
    /// A device or recovery code adds a passkey to `profile`, which exists.
    AddPasskey {
        code: Uuid,
        profile: Uuid,
        registration: PasskeyRegistration,
    },
}

#[derive(Deserialize)]
struct JoinOptionsBody {
    code: String,
    name: String,
}

/// Someone new enters a code and the name they chose. The code is checked now and used up once
/// their passkey is made.
async fn join_options(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JoinOptionsBody>,
) -> Result<Response, Response> {
    let state = &state;
    let party = available(state)?;
    require_new_browser(state, &headers).await?;
    let name = profiles::profile_name(&body.name)
        .ok_or_else(|| refused(StatusCode::BAD_REQUEST, "name"))?;
    let code = found_code(
        profiles::good_code(&state.pool, &body.code).await,
        "join code",
    )?;
    let profile = Uuid::new_v4();
    Ok(registering(
        state,
        &party,
        profile,
        &name.clone(),
        None,
        |registration| Ceremony::Join {
            code,
            name,
            profile,
            registration,
        },
    ))
}

/// Starts making a passkey for the profile, excluding the ones it holds, and answers with the
/// options and the sealed ceremony.
pub(super) fn registering(
    state: &AppState,
    party: &Webauthn,
    profile: Uuid,
    name: &str,
    held: Option<Vec<CredentialID>>,
    ceremony: impl FnOnce(PasskeyRegistration) -> Ceremony,
) -> Response {
    match registration_options(party, profile, name, held) {
        Ok((options, registration)) => begun(state, &ceremony(registration), Json(options)),
        Err(error) => failed("passkey options", &error),
    }
}

/// Start a local registration for a discoverable passkey. Keep the challenge
/// state on the server or in its sealed ceremony, never in the options.
pub(crate) fn registration_options(
    party: &Webauthn,
    profile: Uuid,
    name: &str,
    held: Option<Vec<CredentialID>>,
) -> WebauthnResult<(serde_json::Value, PasskeyRegistration)> {
    let (options, state) = party.start_passkey_registration(profile, name, name, held)?;
    // Local sign-in asks for no username.
    let mut options = json!(options);
    options["publicKey"]["authenticatorSelection"]["residentKey"] = json!("required");
    options["publicKey"]["authenticatorSelection"]["requireResidentKey"] = json!(true);
    Ok((options, state))
}

/// What a code was made for, or a refusal when it is unknown, used or expired.
pub(super) fn found_code<T>(
    found: Result<Option<T>, sqlx::Error>,
    what: &'static str,
) -> Result<T, Response> {
    match found {
        Ok(Some(good)) => Ok(good),
        Ok(None) => Err(refused(StatusCode::CONFLICT, "code")),
        Err(error) => Err(failed(what, &error)),
    }
}

/// The passkey a browser just made, with the name it asked for.
#[derive(Deserialize)]
pub(super) struct MadeBody {
    credential: RegisterPublicKeyCredential,
    label: Option<String>,
}

/// A passkey the browser made in the ceremony this browser began, checked, and its label.
pub(super) struct Made<T> {
    pub asked: T,
    pub passkey: Passkey,
    pub label: String,
}

/// Checks the passkey in `body` against the ceremony this browser began, which it ends. Refused
/// when there was none, it made no passkey, the passkey does not answer it, or `asked` finds the
/// ceremony is not the kind this route ends.
pub(super) async fn made<T>(
    state: &AppState,
    headers: &HeaderMap,
    body: MadeBody,
    asked: impl FnOnce(Ceremony) -> Option<T>,
) -> Result<Made<T>, Response> {
    let denied = || refused(StatusCode::FORBIDDEN, "denied");
    let party = available(state)?;
    let ceremony = ceremony(state, headers).await.ok_or_else(denied)?;
    let (Ceremony::Join { registration, .. }
    | Ceremony::AddPasskey { registration, .. }
    | Ceremony::ProviderSetup { registration, .. }) = &ceremony
    else {
        return Err(denied());
    };
    let passkey = party
        .finish_passkey_registration(&body.credential, registration)
        .map_err(|error| {
            tracing::debug!(%error, "a passkey registration was refused");
            denied()
        })?;
    let label = body
        .label
        .as_deref()
        .and_then(profiles::profile_name)
        .unwrap_or_else(|| "Passkey".to_string());
    let asked = asked(ceremony).ok_or_else(denied)?;
    Ok(Made {
        asked,
        passkey,
        label,
    })
}

/// Signs in with the passkey just saved on `profile`, or says why it was not: its code went
/// first, or saving failed.
pub(super) fn saved(
    state: &AppState,
    saved: Result<Option<Issued>, IssueError>,
    what: &'static str,
) -> Response {
    match saved {
        Ok(Some(issued)) => signed_in(state, &issued),
        Ok(None) => refused(StatusCode::CONFLICT, "code"),
        Err(error) => failed(what, &error),
    }
}

/// Makes the profile with the passkey the browser just made, using up the code.
async fn join(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<MadeBody>,
) -> Result<Response, Response> {
    require_new_browser(&state, &headers).await?;
    let made = made(&state, &headers, body, |ceremony| match ceremony {
        Ceremony::Join {
            code,
            name,
            profile,
            ..
        } => Some((code, name, profile)),
        _ => None,
    })
    .await?;
    let result = make_profile(&state, &headers, made).await;
    Ok(saved(&state, result, "passkey join"))
}

// Another tab may have signed in between the options and the passkey prompt.
async fn require_new_browser(state: &AppState, headers: &HeaderMap) -> Result<(), Response> {
    if !super::origin::same_origin(&state.public_url, headers) {
        return Err(refused(StatusCode::FORBIDDEN, "address"));
    }
    if session::checked_session(state, headers)
        .await
        .map_err(|err| failed("check enrollment session", &err))?
        .is_some()
    {
        return Err(refused(StatusCode::CONFLICT, "signed_in"));
    }
    Ok(())
}

/// Uses up the code to make the profile with its first passkey. None when the code went first.
async fn make_profile(
    state: &AppState,
    headers: &HeaderMap,
    made: Made<(Uuid, String, Uuid)>,
) -> Result<Option<Issued>, IssueError> {
    let (code, name, profile) = &made.asked;
    let mut change = state.pool.begin().await?;
    if !profiles::join(&mut change, *code, *profile, name).await? {
        return Ok(None);
    }
    commit_registration(state, headers, change, *profile, &made, None).await
}

/// For both local and provider-first enrollment the new session belongs to
/// the passkey. No profile, link or code consumption survives a failed issue.
async fn commit_registration<T>(
    state: &AppState,
    headers: &HeaderMap,
    mut change: prism3d_host_db::Transaction<'_>,
    profile: Uuid,
    made: &Made<T>,
    confirmation_expiry: Option<u64>,
) -> Result<Option<Issued>, IssueError> {
    let id = passkey_store::add(&mut change, profile, &made.passkey, &made.label).await?;
    let issued = session::issue(state, headers, &mut change, Way::Passkey(id), profile, 0).await?;
    // Even session issuance can wait for a lock. A fresh challenge must not
    // extend the provider confirmation while the transaction is in flight.
    if confirmation_expiry.is_some_and(|expiry| !super::cookie::brief_is_live(expiry)) {
        return Ok(None);
    }
    change.commit().await?;
    Ok(Some(issued))
}

/// The ceremony this browser began, once: a sealed state is used up when it is opened.
pub(super) async fn ceremony(state: &AppState, headers: &HeaderMap) -> Option<Ceremony> {
    let sealed = named_cookie(headers, CEREMONY_COOKIE)?;
    let ceremony = open_brief(&state.session_key, &sealed)?;
    consume_login_state(&state.pool, &sealed)
        .await
        .unwrap_or(false)
        .then_some(ceremony)
}

/// The options for the browser, with the ceremony sealed in a cookie only these routes receive.
fn begun(state: &AppState, ceremony: &Ceremony, options: impl IntoResponse) -> Response {
    let sealed = seal_brief(&state.session_key, ceremony);
    let cookie = ceremony_cookie(Some(&sealed), &state.public_url);
    with_cookies(options.into_response(), &[cookie])
}

fn signed_in(state: &AppState, issued: &Issued) -> Response {
    let done = ceremony_cookie(None, &state.public_url);
    with_cookies(
        StatusCode::NO_CONTENT.into_response(),
        &[set_session(issued, &state.public_url), done],
    )
}

fn with_cookies(mut response: Response, cookies: &[String]) -> Response {
    for cookie in cookies {
        if let Ok(value) = HeaderValue::from_str(cookie) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
    }
    response
}

/// A refusal the sign-in screen can explain: `error` is one word, such as `code` or `denied`.
pub(super) fn refused(status: StatusCode, error: &'static str) -> Response {
    (status, Json(json!({ "error": error }))).into_response()
}

pub(super) fn failed(what: &'static str, error: &dyn std::fmt::Debug) -> Response {
    tracing::warn!(?error, "{what} failed");
    refused(StatusCode::SERVICE_UNAVAILABLE, "unavailable")
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::failed;

    #[test]
    fn a_failure_behind_a_ceremony_says_only_that_it_is_unavailable() {
        assert_eq!(
            failed("passkey use", &"database gone").status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
