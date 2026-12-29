use std::sync::Arc;

use axum::{
    Form,
    extract::{OriginalUri, Path, Query, State, rejection::FormRejection},
    response::{Html, IntoResponse, Redirect},
};
use http::{HeaderMap, Uri, header};
use prism3d_http::{ApiError, ApiResult};
use serde::Deserialize;
use url::Url;
use uuid::Uuid;

use super::{Broker, CALLBACK_PATH, CONFIRM_PATH, START_PATH, denied, store_error};
use crate::{
    cookie_headers::named_cookie,
    hosted_approval::{
        ApprovalPurpose,
        broker::ceremony::{BrowserAttempt, Context, Provider},
        request::APPROVAL_WINDOW,
    },
};

/// Authorization codes and their query metadata should fit well below normal HTTP limits.
const MAX_CALLBACK_QUERY_BYTES: usize = 4096;

/// The optional presentation hint is at most one short provider name.
const MAX_SHOW_QUERY_BYTES: usize = 32;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ShowQuery {
    provider: Option<Provider>,
}

pub(super) async fn show(
    State(broker): State<Arc<Broker>>,
    Path(handle): Path<Uuid>,
    OriginalUri(uri): OriginalUri,
) -> ApiResult<Html<String>> {
    if uri
        .query()
        .is_some_and(|query| query.len() > MAX_SHOW_QUERY_BYTES)
    {
        return Err(denied());
    }
    let Query(query) = Query::<ShowQuery>::try_from_uri(&uri)
        .map_err(|error| malformed_browser_input("review link", error.status()))?;
    let context = broker.context(handle).await?;
    let summary = summary(&context)?;
    // This only selects which fixed buttons to render; it never authorizes a provider attempt.
    let forms = [Provider::Google, Provider::Github]
        .into_iter()
        .filter(|provider| query.provider.is_none_or(|hint| hint == *provider))
        .map(|provider| {
            let path = provider.as_str();
            let name = match provider {
                Provider::Google => "Google",
                Provider::Github => "GitHub",
            };
            format!(
                "<form method=post action='{START_PATH}/{handle}/{path}'>\
                 <button>Continue with {name}</button></form>"
            )
        })
        .collect::<String>();
    Ok(Html(format!(
        "<!doctype html><meta charset=utf-8><title>Prism3D Identity</title>{summary}{forms}"
    )))
}

pub(super) async fn start(
    State(broker): State<Arc<Broker>>,
    Path((handle, provider)): Path<(Uuid, Provider)>,
    headers: HeaderMap,
) -> ApiResult {
    broker.require_origin(&headers)?;
    broker.context(handle).await?;
    let start = broker
        .store
        .begin_ceremony(handle, provider, broker.clock.as_ref())
        .await
        .map_err(store_error)?;
    let callback = broker.callback_url(provider);
    let authorize = broker
        .providers
        .authorize(provider, &callback, start.id, &start.challenge);
    let cookie = browser_cookie(start.id, Some(start.proof));
    Ok((
        [(header::SET_COOKIE, cookie)],
        Redirect::to(authorize.as_str()),
    )
        .into_response())
}

pub(super) async fn google(
    State(broker): State<Arc<Broker>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> ApiResult<Redirect> {
    callback(&broker, Provider::Google, &uri, headers).await
}

pub(super) async fn github(
    State(broker): State<Arc<Broker>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> ApiResult<Redirect> {
    callback(&broker, Provider::Github, &uri, headers).await
}

#[derive(Deserialize)]
struct Callback {
    state: Uuid,
    code: Option<String>,
    error: Option<String>,
}

async fn callback(
    broker: &Broker,
    provider: Provider,
    uri: &Uri,
    headers: HeaderMap,
) -> ApiResult<Redirect> {
    if !uri
        .query()
        .is_some_and(|query| query.len() <= MAX_CALLBACK_QUERY_BYTES)
    {
        return Err(denied());
    }
    let Query(query) = Query::<Callback>::try_from_uri(uri)
        .map_err(|error| malformed_browser_input("callback", error.status()))?;
    let attempt = browser_attempt(query.state, &headers)?;
    let challenge = broker
        .store
        .claim_callback(attempt, provider, broker.clock.as_ref())
        .await
        .map_err(store_error)?;
    let code = query
        .code
        .filter(|code| !code.is_empty() && query.error.is_none())
        .ok_or_else(denied)?;
    let callback = broker.callback_url(provider);
    let identity = broker.providers.exchange(provider, &callback, &code, &challenge, broker.clock.as_ref())
        .await
        .map_err(|error| match error {
            super::providers::ProviderError::Rejected | super::providers::ProviderError::Jwt(_) => denied(),
            super::providers::ProviderError::Http(_) | super::providers::ProviderError::Status(_) |
            super::providers::ProviderError::ResponseLimit | super::providers::ProviderError::Json(_) => ApiError::Upstream {
                code: "provider_unavailable",
                reason: "The provider could not complete verification. Start a new provider attempt.",
            },
        })?;
    let handle = broker
        .store
        .record_provider(attempt, identity, broker.clock.as_ref())
        .await
        .map_err(store_error)?;
    Ok(Redirect::to(&format!(
        "{CONFIRM_PATH}/{handle}/{}",
        attempt.id
    )))
}

pub(super) async fn review(
    State(broker): State<Arc<Broker>>,
    Path((handle, id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> ApiResult<Html<String>> {
    let attempt = browser_attempt(id, &headers)?;
    let (context, provider) = broker
        .store
        .reviewed_context(handle, attempt, (broker.clock)())
        .await
        .map_err(store_error)?;
    broker.require_registration(&context)?;
    let summary = summary(&context)?;
    let provider = match provider {
        Provider::Google => "Google",
        Provider::Github => "GitHub",
    };
    Ok(Html(format!(
        "<!doctype html><meta charset=utf-8><title>Confirm Workshop approval</title>\
         {summary}<p>Continue only if you selected the intended {provider} account and the \
         Workshop, action and comparison code on both screens match. Otherwise close this page.</p>\
         <form method=post action='{CONFIRM_PATH}/{handle}/{id}'>\
         <label>Code from the Workshop tab <input name=comparison_code required maxlength=6></label>\
         <button>Confirm approval</button></form>"
    )))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Confirmation {
    comparison_code: String,
}

pub(super) async fn confirm(
    State(broker): State<Arc<Broker>>,
    Path((handle, id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    form: Result<Form<Confirmation>, FormRejection>,
) -> ApiResult {
    broker.require_origin(&headers)?;
    let attempt = browser_attempt(id, &headers)?;
    let Form(form) =
        form.map_err(|error| malformed_browser_input("confirmation", error.status()))?;
    broker.context(handle).await?;
    broker
        .store
        .confirm_browser(
            handle,
            attempt,
            &form.comparison_code,
            &broker.signer,
            broker.clock.as_ref(),
        )
        .await
        .map_err(store_error)?;
    Ok((
        [(header::SET_COOKIE, browser_cookie(id, None))],
        Html("<!doctype html><meta charset=utf-8><title>Approved</title><p>Return to the Workshop tab.</p>"),
    ).into_response())
}

fn malformed_browser_input(stage: &'static str, status: http::StatusCode) -> ApiError {
    // Extractor messages may quote callback queries or form values.
    tracing::debug!(stage, %status, "malformed hosted approval input");
    denied()
}

fn summary(context: &Context) -> ApiResult<String> {
    let origin = context.origin().map_err(store_error)?;
    let action = match context.purpose() {
        ApprovalPurpose::Setup => "Set up a Workshop",
        ApprovalPurpose::Join => "Join a Workshop",
        ApprovalPurpose::SignIn => "Sign in",
        ApprovalPurpose::Link => "Link online sign-in",
    };
    Ok(format!(
        "<h1>{action}</h1><dl><dt>Workshop</dt><dd>{}</dd><dt>Comparison code</dt><dd>{}</dd></dl>",
        text(origin.as_str()),
        text(&context.comparison_code)
    ))
}

fn text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn browser_attempt(id: Uuid, headers: &HeaderMap) -> ApiResult<BrowserAttempt> {
    let proof = named_cookie(headers, &cookie_name(id))
        .and_then(|value| Uuid::parse_str(&value).ok())
        .ok_or_else(denied)?;
    Ok(BrowserAttempt { id, proof })
}

fn cookie_name(id: Uuid) -> String {
    format!("__Host-prism3d-approval-{}", id.simple())
}

fn browser_cookie(id: Uuid, proof: Option<Uuid>) -> String {
    let age = if proof.is_some() {
        APPROVAL_WINDOW.as_secs()
    } else {
        0
    };
    let proof = proof.map_or_else(String::new, |proof| proof.to_string());
    format!(
        "{}={proof}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={age}",
        cookie_name(id)
    )
}

impl Broker {
    async fn context(&self, handle: Uuid) -> ApiResult<Context> {
        let context = self
            .store
            .hosted_context(handle, (self.clock)())
            .await
            .map_err(store_error)?;
        self.require_registration(&context)?;
        Ok(context)
    }

    fn require_registration(&self, context: &Context) -> ApiResult<()> {
        let origin = context.origin().map_err(store_error)?;
        self.registrations
            .workshop(context.installation())
            .filter(|workshop| workshop.origin == origin)
            .map(|_| ())
            .ok_or_else(denied)
    }

    fn require_origin(&self, headers: &HeaderMap) -> ApiResult<()> {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        if origins.next().and_then(|value| value.to_str().ok()) == Some(self.origin.as_str())
            && origins.next().is_none()
        {
            Ok(())
        } else {
            Err(denied())
        }
    }

    fn callback_url(&self, provider: Provider) -> Url {
        let mut callback = self.poll_endpoint.clone();
        callback.set_path(&format!("{CALLBACK_PATH}/{}", provider.as_str()));
        callback
    }
}
