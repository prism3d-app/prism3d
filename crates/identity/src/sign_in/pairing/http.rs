//! Local POST protocol. The reviewing browser never receives requester
//! proofs; the requester never receives the review handle or approving key.

mod qr;
mod reviews;

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use super::{Error, Host, Pairing, Purpose, Requester, origin};
use crate::cookie_headers::{
    AmbiguousCookie, SESSION_COOKIE, named_cookie, set_session, unique_cookie,
};
use crate::error::{ApiError, ApiResult, internal};

pub(in crate::sign_in) use reviews::personal_routes;

const BAD: ApiError = ApiError::Status(StatusCode::BAD_REQUEST);
const DENIED: ApiError = ApiError::Status(StatusCode::FORBIDDEN);
const MAX_BODY: usize = 32 * 1024;

type Body<T> = Result<Json<T>, JsonRejection>;

fn remaining_ms(expires_at: DateTime<Utc>) -> i64 {
    (expires_at - Utc::now()).num_milliseconds().max(0)
}

pub(in crate::sign_in) fn requester_routes() -> Router<Host> {
    Router::new()
        .route("/login/pairing/start", post(start))
        .route("/login/pairing/status", post(status))
        .route("/login/pairing/cancel", post(cancel))
        .route("/login/pairing/options", post(options))
        .route("/login/pairing/complete", post(complete))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

fn refusal(error: Error) -> ApiError {
    match error {
        Error::Address | Error::Denied | Error::FreshProof => DENIED,
        Error::SignedIn => ApiError::CodedStatus {
            status: StatusCode::CONFLICT,
            code: "signed_in",
        },
        Error::Unavailable => ApiError::Status(StatusCode::GONE),
        Error::Limited => ApiError::Status(StatusCode::TOO_MANY_REQUESTS),
        Error::Database(_) | Error::Issue(_) => {
            tracing::error!("local browser pairing unavailable");
            ApiError::Status(StatusCode::SERVICE_UNAVAILABLE)
        }
    }
}

fn request<'a, T>(
    host: &'a Host,
    headers: &'a HeaderMap,
    body: Body<T>,
) -> ApiResult<(Pairing<'a>, T)> {
    let site = Pairing::new(host, headers).map_err(refusal)?;
    if !origin::header_is(
        headers,
        header::HeaderName::from_static("x-workshop-pairing"),
        "browser",
    ) {
        return Err(DENIED);
    }
    // Never echo JSON rejection details: the bad value can be a proof.
    let Json(value) = body.map_err(|err| ApiError::Status(err.status()))?;
    Ok((site, value))
}

fn proof(value: &str) -> Option<[u8; 32]> {
    if value.len() != 43 {
        return None;
    }
    URL_SAFE_NO_PAD.decode(value).ok()?.try_into().ok()
}

fn random() -> ApiResult<[u8; 32]> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(internal("pairing randomness"))?;
    Ok(bytes)
}

// Independent per-request cookies keep simultaneous first starts from
// overwriting each other. Only the non-authorizing rate bucket is shared.
fn cookie_name(site: &Pairing<'_>, id: Option<Uuid>) -> String {
    let prefix = if site.origin.starts_with("https:") {
        "__Host-"
    } else {
        ""
    };
    let suffix = id.map_or_else(|| "starts".to_owned(), |id| id.simple().to_string());
    format!("{prefix}prism3d_pairing_{suffix}")
}

fn cookie(site: &Pairing<'_>, name: &str, bytes: &[u8; 32]) -> ApiResult<HeaderValue> {
    let secure = if site.origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    let value = URL_SAFE_NO_PAD.encode(bytes);
    let age = super::LIFETIME.num_seconds();
    HeaderValue::from_str(&format!(
        "{name}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={age}{secure}"
    ))
    .map_err(internal("pairing cookie"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    purpose: Purpose,
    tab_proof: String,
}

async fn start(
    State(host): State<Host>,
    headers: HeaderMap,
    body: Body<Start>,
) -> ApiResult<Response> {
    let (site, start) = request(&host, &headers, body)?;
    let tab = proof(&start.tab_proof).ok_or(BAD)?;
    let browser = random()?;
    let name = cookie_name(&site, None);
    let bucket = match unique_cookie(&headers, &name).map_err(|AmbiguousCookie| DENIED)? {
        Some(value) => proof(value).ok_or(DENIED)?,
        None => random()?,
    };
    let requester = Requester::new(browser, tab);
    let started = site
        .start_for(&requester, start.purpose, &bucket)
        .await
        .map_err(refusal)?;
    let packet = json!({
        "id": started.id, "code": started.code, "expires_at": started.expires_at,
        "origin": site.origin, "purpose": start.purpose,
        "qr": qr::review_code(&site.origin, &started.code),
        "remaining_ms": remaining_ms(started.expires_at),
    });
    let mut response = (StatusCode::CREATED, Json(packet)).into_response();
    let fields = response.headers_mut();
    fields.append(header::SET_COOKIE, cookie(&site, &name, &bucket)?);
    fields.append(
        header::SET_COOKIE,
        cookie(&site, &cookie_name(&site, Some(started.id)), &browser)?,
    );
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Attempt {
    id: Uuid,
    purpose: Purpose,
    tab_proof: String,
}

fn requester(site: &Pairing<'_>, id: Uuid, tab: &str) -> ApiResult<Requester> {
    let browser = named_cookie(site.headers, &cookie_name(site, Some(id)))
        .and_then(|value| proof(&value))
        .ok_or(DENIED)?;
    Ok(Requester::new(browser, proof(tab).ok_or(BAD)?))
}

async fn status(
    State(host): State<Host>,
    headers: HeaderMap,
    body: Body<Attempt>,
) -> ApiResult<Json<Value>> {
    let (site, attempt) = request(&host, &headers, body)?;
    let device = requester(&site, attempt.id, &attempt.tab_proof)?;
    let state = site
        .status(&device, attempt.id, attempt.purpose)
        .await
        .map_err(refusal)?;
    Ok(Json(json!({ "state": state })))
}

async fn cancel(
    State(host): State<Host>,
    headers: HeaderMap,
    body: Body<Attempt>,
) -> ApiResult<StatusCode> {
    let (site, attempt) = request(&host, &headers, body)?;
    let device = requester(&site, attempt.id, &attempt.tab_proof)?;
    site.cancel(&device, attempt.id, attempt.purpose)
        .await
        .map_err(refusal)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn options(
    State(host): State<Host>,
    headers: HeaderMap,
    body: Body<Attempt>,
) -> ApiResult<Json<Value>> {
    let (site, attempt) = request(&host, &headers, body)?;
    let device = requester(&site, attempt.id, &attempt.tab_proof)?;
    if attempt.purpose != Purpose::Passkey {
        return Err(BAD);
    }
    site.options(&device, attempt.id)
        .await
        .map(Json)
        .map_err(refusal)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Finish {
    id: Uuid,
    purpose: Purpose,
    tab_proof: String,
    ceremony: Option<String>,
    credential: Option<RegisterPublicKeyCredential>,
}

async fn complete(
    State(host): State<Host>,
    headers: HeaderMap,
    body: Body<Finish>,
) -> ApiResult<Response> {
    let (site, finish) = request(&host, &headers, body)?;
    unique_cookie(&headers, SESSION_COOKIE).map_err(|AmbiguousCookie| DENIED)?;
    let device = requester(&site, finish.id, &finish.tab_proof)?;
    let enrollment = match (finish.purpose, finish.ceremony, finish.credential) {
        (Purpose::Session, None, None) => None,
        (Purpose::Passkey, Some(ceremony), Some(key)) => Some(
            site.verify(&device, finish.id, &ceremony, &key)
                .map_err(refusal)?,
        ),
        _ => return Err(BAD),
    };
    let issued = site
        .complete(&device, finish.id, enrollment)
        .await
        .map_err(refusal)?;
    let cookie = set_session(&issued, &site.origin);
    Ok((StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response())
}
