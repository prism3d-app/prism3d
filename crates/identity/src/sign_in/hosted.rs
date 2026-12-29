//! Local browser endpoints. The browser carries no broker assertion or local
//! session authority between origins. Each request has independent proofs.

mod error;
mod pending;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use super::origin::{header_is, same_origin};
use crate::Host;
use crate::browser_sessions::Mode;
use crate::cookie::safe_next;
use crate::cookie_headers::named_cookie;
use crate::error::{ApiError, ApiResult};
use crate::hosted_approval::enrollment::EnrollmentPurpose;
use crate::hosted_approval::{BrowserProof, RequestId, TabProof};

use error::hosted_refusal;
use pending::{Flow, Operation, Slot};

const BROWSER_ACTION: &str = "x-prism3d-hosted-action";
const DENIED: ApiError = ApiError::Status(StatusCode::FORBIDDEN);
const BAD_REQUEST: ApiError = ApiError::Status(StatusCode::BAD_REQUEST);

pub(super) fn routes(host: &Host) -> Router<Host> {
    if host.hosted_approvals.is_none() {
        return Router::new();
    }
    let Ok(flow) = Flow::new(host.clone()) else {
        tracing::error!("could not initialize configured hosted sign-in transport");
        return Router::new();
    };
    router(flow)
}

#[cfg(test)]
pub(super) fn fixture_routes(
    host: Host,
    http: crate::hosted_approval::ApprovalHttp,
) -> Router<Host> {
    router(Flow::with_transport(host, http))
}

fn router<S: Clone + Send + Sync + 'static>(flow: Flow) -> Router<S> {
    Router::new()
        .route("/login/hosted/start", post(start))
        .route("/login/hosted/poll", post(poll))
        .route("/login/hosted/cancel", post(cancel))
        .route("/login/hosted/complete", post(complete))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .with_state(flow)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Google,
    GitHub,
}

impl Provider {
    fn hint(&self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::GitHub => "github",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    provider: Provider,
    tab_proof: String,
    remember: bool,
    next: Option<String>,
    enrollment: Option<NewMember>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewMember {
    purpose: EnrollmentKind,
    code: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum EnrollmentKind {
    Setup,
    Join,
}

impl From<EnrollmentKind> for EnrollmentPurpose {
    fn from(value: EnrollmentKind) -> Self {
        match value {
            EnrollmentKind::Setup => Self::Setup,
            EnrollmentKind::Join => Self::Join,
        }
    }
}

#[derive(Serialize)]
struct Started {
    id: RequestId,
    review_url: String,
    comparison_code: String,
    expires_at: u64,
}

async fn start(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<Start>,
) -> ApiResult<Response> {
    require_action(&flow.host, &headers)?;
    if super::session::admitted(&flow.host, &headers)
        .await
        .map_err(ApiError::Status)?
    {
        return Err(DENIED);
    }
    let tab = tab_proof(&body.tab_proof)?;
    let (browser, encoded) = new_browser()?;
    let mode = if body.remember {
        Mode::Personal
    } else {
        Mode::Shared
    };
    let permit = flow.reserve().await?;
    let op = Operation::start(&flow.host, body.enrollment, mode, &browser, &tab).await?;
    let request = op.request();
    let started = flow.register(request, body.provider.hint()).await?;
    let id = started.id;
    flow.insert(op, safe_next(body.next.as_deref()), permit)
        .await;
    with_cookie(
        StatusCode::CREATED,
        Json(started),
        cookie(id, Some(&encoded)),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Attempt {
    id: RequestId,
    tab_proof: String,
}

async fn poll(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<Attempt>,
) -> ApiResult<Response> {
    let (entry, browser, tab) = access(&flow, &headers, body.id, &body.tab_proof).await?;
    match flow.poll(&entry, &browser, &tab, &headers).await {
        Ok(result) => finish_response(&flow, body.id, result).await,
        Err(ApiError::Status(StatusCode::TOO_MANY_REQUESTS)) => {
            Ok((StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "2")]).into_response())
        }
        Err(error) => Err(error),
    }
}

async fn cancel(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<Attempt>,
) -> ApiResult<Response> {
    let (entry, browser, tab) = access(&flow, &headers, body.id, &body.tab_proof).await?;
    flow.cancel(&entry, &browser, &tab).await?;
    flow.remove(body.id).await;
    with_cookie(StatusCode::NO_CONTENT, (), cookie(body.id, None))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FinishEnrollment {
    id: RequestId,
    tab_proof: String,
    credential: RegisterPublicKeyCredential,
}

async fn complete(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<FinishEnrollment>,
) -> ApiResult<Response> {
    let (entry, browser, tab) = access(&flow, &headers, body.id, &body.tab_proof).await?;
    let result = flow
        .enroll(&entry, &browser, &tab, &headers, &body.credential)
        .await?;
    finish_response(&flow, body.id, result).await
}

async fn finish_response(
    flow: &Flow,
    id: RequestId,
    result: pending::Progress,
) -> ApiResult<Response> {
    use pending::Progress;
    match result {
        Progress::Waiting => Ok(StatusCode::ACCEPTED.into_response()),
        Progress::Passkey(registration) => {
            Ok(Json(serde_json::json!({ "registration": registration })).into_response())
        }
        Progress::SignedIn { signed_in, next } => {
            flow.remove(id).await;
            let mut response = with_cookie(
                StatusCode::OK,
                Json(serde_json::json!({ "next": next })),
                cookie(id, None),
            )?;
            response.headers_mut().append(
                header::SET_COOKIE,
                cookie_header(signed_in.into_set_cookie())?,
            );
            Ok(response)
        }
    }
}

async fn access(
    flow: &Flow,
    headers: &HeaderMap,
    id: RequestId,
    tab: &str,
) -> ApiResult<(Slot, BrowserProof, TabProof)> {
    require_action(&flow.host, headers)?;
    let secret = named_cookie(headers, &cookie_name(id)).ok_or(DENIED)?;
    let browser = BrowserProof::from_bytes(proof_bytes(&secret).ok_or(DENIED)?);
    let tab = tab_proof(tab)?;
    Ok((flow.get(id).await?, browser, tab))
}

fn require_action(host: &Host, headers: &HeaderMap) -> ApiResult<()> {
    if same_origin(&host.public_url, headers)
        && header_is(
            headers,
            header::HeaderName::from_static(BROWSER_ACTION),
            "browser",
        )
    {
        return Ok(());
    }
    Err(DENIED)
}

fn proof_bytes(value: &str) -> Option<[u8; 32]> {
    if value.len() != 43 {
        return None;
    }
    URL_SAFE_NO_PAD.decode(value).ok()?.try_into().ok()
}

fn tab_proof(value: &str) -> ApiResult<TabProof> {
    Ok(TabProof::from_bytes(proof_bytes(value).ok_or(BAD_REQUEST)?))
}

fn new_browser() -> ApiResult<(BrowserProof, String)> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(hosted_refusal("browser proof"))?;
    Ok((
        BrowserProof::from_bytes(bytes),
        URL_SAFE_NO_PAD.encode(bytes),
    ))
}

fn cookie_name(id: RequestId) -> String {
    format!("__Host-prism3d_approval_{}", id.uuid().simple())
}

fn cookie(id: RequestId, value: Option<&str>) -> String {
    let age = if value.is_some() { 300 } else { 0 };
    format!(
        "{}={}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age={age}",
        cookie_name(id),
        value.unwrap_or_default(),
    )
}

fn cookie_header(value: String) -> ApiResult<HeaderValue> {
    HeaderValue::from_str(&value).map_err(hosted_refusal("set cookie"))
}

fn with_cookie(status: StatusCode, body: impl IntoResponse, cookie: String) -> ApiResult<Response> {
    let mut response = (status, body).into_response();
    response
        .headers_mut()
        .append(header::SET_COOKIE, cookie_header(cookie)?);
    Ok(response)
}
