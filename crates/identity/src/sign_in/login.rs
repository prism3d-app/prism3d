//! Signing in: the login screen, the redirect to a provider, the callback, and signing out.
//! These routes are open, because they are how a caller gets a session.

mod form_return;

use axum::extract::{Form, OriginalUri, Query, State};
use axum::http::HeaderMap;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::cookie::{
    Join, LoginState, Way, login_state, open_login_state, random_token, safe_next,
};
use super::flow;
use super::logout::logout;
use super::permissions::{self, Action};
use super::profiles::{self, Admission, Arrival};
use super::provider::{configured, consume_login_state};
use super::session::{self, LOGIN_COOKIE, admitted, named_cookie, set_login, set_session};
use crate::app::AppState;
use crate::app::see_other;
use crate::browser_sessions::Issued;
use crate::error::ApiResult;
use crate::error::internal;
use crate::pages::login_page;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/login", get(login))
        .route("/login/return/{*page}", get(return_to))
        .route("/login/start", get(start))
        .route("/login/join", post(join))
        .route(
            "/login/callback",
            get(callback_query).post(form_return::callback),
        )
        .route(
            crate::cookie_headers::INVITE_RETURN_PATH,
            get(form_return::resume),
        )
        .route("/logout", post(logout))
        .route("/api/sign-in", get(sign_in_choices))
}

#[derive(Deserialize)]
struct LoginQuery {
    next: Option<String>,
    error: Option<String>,
    stay: Option<String>,
}

/// With one provider and nothing to show, go straight to that provider.
/// Someone already signed in goes on to the validated destination.
async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<LoginQuery>,
) -> Response {
    let next = safe_next(query.next.as_deref());
    match admitted(&state, &headers).await {
        Ok(true) => return see_other(&next, None),
        Ok(false) => {}
        Err(status) => return status.into_response(),
    }
    let providers = state.providers.as_slice();
    let setup = match profiles::setup_due(&state.pool).await {
        Ok(setup) => setup,
        Err(error) => return internal("workshop initialization")(error).into_response(),
    };
    let passkeys = super::relying_party::relying_party(&state).is_some();
    let other_choice = setup || passkeys || state.hosted_approvals.is_some();
    if let Some(start) = straight_to(providers, &query, other_choice, &next) {
        return see_other(&start, None);
    }
    if let Some(index) = &state.login_index {
        return Html(crate::pages::login_shell(index, &next, state.product)).into_response();
    }
    Html(plain_login(
        providers,
        query.error.as_deref(),
        setup,
        &next,
        state.product,
    ))
    .into_response()
}

/// The only provider's start, when there is nothing to show first: no error, no "stay", and no
/// other choice, such as a setup code to enter or a passkey to sign in with.
fn straight_to(
    providers: &[super::provider::Provider],
    query: &LoginQuery,
    other_choice: bool,
    next: &str,
) -> Option<String> {
    let quiet = query.error.is_none() && query.stay.is_none();
    match providers {
        [only] if quiet && !other_choice => Some(format!(
            "/login/start?provider={}&next={}",
            only.id,
            urlencoding::encode(next)
        )),
        _ => None,
    }
}

/// The page served without the web app. It has no form for a code, so while setup is due it says
/// setup needs the web app and offers no provider, whose sign-in could only be refused.
fn plain_login(
    providers: &[super::provider::Provider],
    error: Option<&str>,
    setup: bool,
    next: &str,
    product: crate::Product,
) -> String {
    if setup {
        return login_page(&[], Some("setup"), next, product);
    }
    let names: Vec<(Uuid, String)> = providers
        .iter()
        .map(|provider| (provider.id, provider.name.clone()))
        .collect();
    login_page(&names, error, next, product)
}

/// The proxy prefixes the original path and query with `/login/return`. Keep its
/// encoding so sign-in returns to the same bookmark, not a decoded variant.
async fn return_to(OriginalUri(uri): OriginalUri) -> Response {
    let next = uri
        .path_and_query()
        .and_then(|address| address.as_str().strip_prefix("/login/return"));
    let next = safe_next(next);
    see_other(&format!("/login?next={}", urlencoding::encode(&next)), None)
}

#[derive(Serialize)]
struct SignInChoices {
    /// The workshop's address, `PRISM3D_PUBLIC_URL`. Passkeys and providers work only there, so a
    /// page opened at another, such as `127.0.0.1` for `localhost`, sends the person to it.
    address: String,
    /// True when browsers offer passkeys at the workshop's address.
    passkeys: bool,
    providers: Vec<SignInChoice>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    hosted: bool,
    /// True only until the first enrollment commits.
    setup: bool,
}

#[derive(Serialize)]
struct SignInChoice {
    id: Uuid,
    name: String,
}

async fn sign_in_choices(State(state): State<AppState>) -> ApiResult<Json<SignInChoices>> {
    let setup = profiles::setup_due(&state.pool)
        .await
        .map_err(internal("workshop initialization"))?;
    let providers = state
        .providers
        .iter()
        .map(|provider| SignInChoice {
            id: provider.id,
            name: provider.name.clone(),
        })
        .collect();
    Ok(Json(SignInChoices {
        address: state.public_url.trim_end_matches('/').to_string(),
        passkeys: super::relying_party::relying_party(&state).is_some(),
        providers,
        hosted: state.hosted_approvals.is_some(),
        setup,
    }))
}

#[derive(Deserialize)]
struct StartQuery {
    provider: Uuid,
    next: Option<String>,
}

async fn start(State(state): State<AppState>, Query(query): Query<StartQuery>) -> Response {
    let next = safe_next(query.next.as_deref());
    begin(&state, query.provider, &next, None).await
}

#[derive(Deserialize)]
struct JoinForm {
    code: String,
    name: String,
    provider: Uuid,
    next: Option<String>,
}

/// Bind the purpose before leaving for the provider. Setup also requires a
/// local passkey, so never start it at an origin that cannot register one.
async fn join(
    State(state): State<AppState>,
    headers: HeaderMap,
    Form(form): Form<JoinForm>,
) -> Response {
    let next = safe_next(form.next.as_deref());
    if !super::origin::same_origin(&state.public_url, &headers) {
        return see_other(&login_error("address", &next), None);
    }
    match admitted(&state, &headers).await {
        Ok(true) => return see_other(&login_error("signed_in", &next), None),
        Err(status) => return status.into_response(),
        Ok(false) => {}
    }
    let Some(name) = profiles::profile_name(&form.name) else {
        return see_other(&login_error("name", &next), None);
    };
    let (code, setup) = match profiles::provider_code(&state.pool, &form.code).await {
        Ok(Some(code)) => code,
        Ok(None) => return see_other(&login_error("code", &next), None),
        Err(error) => return internal("join code")(error).into_response(),
    };
    if setup && super::relying_party(&state).is_none() {
        return see_other(&login_error("address", &next), None);
    }
    begin(
        &state,
        form.provider,
        &next,
        Some(Join { code, name, setup }),
    )
    .await
}

/// Sends the browser to the provider with a fresh state, nonce, and PKCE verifier.
async fn begin(state: &AppState, provider_id: Uuid, next: &str, join: Option<Join>) -> Response {
    let next = next.to_string();
    let Some(provider) = configured(&state.providers, provider_id) else {
        return see_other(&login_error("unavailable", &next), None);
    };
    let verifier = random_token();
    let nonce = random_token();
    let bind = random_token();
    let login = LoginState::new(provider.id, &verifier, &nonce, &next, &bind, join);
    let state_value = login_state(&state.session_key, &login);
    let redirect = flow::authorize_redirect(
        &state.http,
        provider,
        &callback_url(&state.public_url),
        &state_value,
        &nonce,
        &verifier,
    )
    .await;
    match redirect {
        Ok(location) => see_other(&location, Some(set_login(&bind, &state.public_url))),
        Err(error) => {
            tracing::warn!(?error, "sign-in failed");
            see_other(&login_error("unavailable", &next), None)
        }
    }
}

#[derive(Deserialize, Serialize)]
struct CallbackParams {
    code: Option<String>,
    state: Option<String>,
}

async fn callback_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<CallbackParams>,
) -> Response {
    finish(state, &headers, params).await
}

/// Completes a login once: only in the browser that started it, and only while the deployment
/// still lists the provider.
async fn finish(state: AppState, headers: &HeaderMap, params: CallbackParams) -> Response {
    let (Some(code), Some(state_value)) = (params.code, params.state) else {
        return see_other("/login?error=denied", None);
    };
    let Some(login) = open_login_state(&state.session_key, &state_value) else {
        return see_other("/login?error=denied", None);
    };
    let denied = || see_other(&login_error("denied", &login.next), None);
    if named_cookie(headers, LOGIN_COOKIE).as_deref() != Some(login.bind.as_str()) {
        return denied();
    }
    if !consume_login_state(&state.pool, &state_value)
        .await
        .unwrap_or(false)
    {
        return denied();
    }
    let Some(provider) = configured(&state.providers, login.provider_id) else {
        return denied();
    };
    let redirect_uri = callback_url(&state.public_url);
    let grant = flow::Grant {
        redirect_uri: &redirect_uri,
        code: &code,
        verifier: &login.verifier,
    };
    let Ok(identity) = flow::exchange(&state.http, provider, &grant, &login.nonce).await else {
        return denied();
    };
    if let Some(join) = login.join.as_ref().filter(|join| join.setup) {
        return super::passkeys::setup::confirmed(
            &state,
            join,
            provider,
            identity.subject,
            &login.next,
        )
        .await
        .unwrap_or_else(|kind| see_other(&login_error(kind, &login.next), None));
    }
    let issued = match provider_session(
        &state,
        headers,
        provider,
        &identity.subject,
        login.join.as_ref(),
    )
    .await
    {
        Ok(issued) => issued,
        Err(kind) => return see_other(&login_error(kind, &login.next), None),
    };
    let next = safe_next(Some(&login.next));
    see_other(&next, Some(set_session(&issued, &state.public_url)))
}

/// Commit the verified link or enrollment and its session together. A linked
/// identity signs in as itself and leaves any code it brought unused.
async fn provider_session(
    state: &AppState,
    headers: &HeaderMap,
    provider: &super::provider::Provider,
    subject: &str,
    join: Option<&Join>,
) -> Result<Issued, &'static str> {
    let arrival = Arrival {
        issuer: provider.issuer(),
        subject,
        provider_name: &provider.name,
        code: join.map(|join| join.code),
        name: join.map_or("", |join| join.name.as_str()),
    };
    let mut tx = state.pool.begin().await.map_err(session_failed)?;
    if join.is_some()
        && permissions::recheck(state, headers, &mut tx, Action::ViewWorkshop)
            .await
            .map_err(session_failed)?
    {
        return Err("signed_in");
    }
    let profile = match profiles::admit(&mut tx, &arrival)
        .await
        .map_err(session_failed)?
    {
        Admission::Linked(profile) | Admission::Joined(profile) => profile,
        Admission::Unknown => return Err("unknown"),
        Admission::CodeGone => return Err("code"),
    };
    let (link, version) = profiles::linked_session(&mut tx, profile, provider.issuer(), subject)
        .await
        .map_err(session_failed)?
        .ok_or("denied")?;
    let way = Way::Linked {
        provider: provider.id,
        link,
    };
    let issued = session::issue(state, headers, &mut tx, way, profile, version)
        .await
        .map_err(session_failed)?;
    tx.commit().await.map_err(session_failed)?;
    Ok(issued)
}

fn session_failed(error: impl std::fmt::Display) -> &'static str {
    tracing::warn!(%error, "could not commit provider sign-in");
    "unavailable"
}

fn login_error(kind: &str, next: &str) -> String {
    let next = safe_next(Some(next));
    if next == "/" {
        format!("/login?error={kind}")
    } else {
        format!("/login?error={kind}&next={}", urlencoding::encode(&next))
    }
}

fn callback_url(public_url: &str) -> String {
    format!("{}/login/callback", public_url.trim_end_matches('/'))
}
