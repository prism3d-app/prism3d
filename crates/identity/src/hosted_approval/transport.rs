//! Authenticated, pinned HTTPS exchange from one Workshop to its broker.

use std::fmt;

use reqwest::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE};
use reqwest::{Client, ClientBuilder, Response, StatusCode, redirect, retry};
use thiserror::Error;
use url::Url;
use uuid::Uuid;

use super::broker::http::{HostedLink, SHOW_PATH};
use super::token::{InstallationInput, InstallationOperation, MAX_ASSERTION_BYTES, trusted_url};
use super::{
    ApprovalError, ApprovalRequest, HostedApprovals, POLL_TIMEOUT, PollAssertion, PollReply,
    ResultId, ServerTime,
};

pub(super) const JWT_MEDIA_TYPE: &str = "application/jwt";
const JSON_MEDIA_TYPE: &str = "application/json";
/// A single broker URL and display code should fit well below the response cap.
const MAX_LINK_BYTES: usize = 4096;
/// Number of hex digits shown in both tabs.
const COMPARISON_CODE_BYTES: usize = 6;

/// Dedicated HTTPS client for outbound broker approvals, independent of direct providers.
pub struct ApprovalHttp(pub(super) Client);

impl ApprovalHttp {
    /// Build a client using trusted Web PKI roots, without a proxy, redirects or automatic retries.
    ///
    /// # Errors
    /// Returns an error if the HTTPS client cannot be initialized.
    pub fn new() -> Result<Self, reqwest::Error> {
        Self::builder().build().map(Self)
    }

    pub(super) fn builder() -> ClientBuilder {
        Client::builder()
            .use_rustls_tls()
            .https_only(true)
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .no_gzip()
            .no_brotli()
            .no_zstd()
            .no_deflate()
    }

    pub(super) async fn poll(
        &self,
        endpoint: Url,
        assertion: PollAssertion,
    ) -> Result<PollReply, PollTransportError> {
        let reply = self.post(endpoint, assertion, JWT_MEDIA_TYPE).await?;
        match reply.status() {
            StatusCode::ACCEPTED => Ok(PollReply::Pending),
            StatusCode::FORBIDDEN => Ok(PollReply::Denied),
            StatusCode::OK => approved(reply).await.map(PollReply::Approved),
            status => Err(PollTransportError::UnexpectedStatus(status)),
        }
    }

    async fn post(
        &self,
        endpoint: Url,
        assertion: PollAssertion,
        accept: &'static str,
    ) -> Result<Response, PollTransportError> {
        // The caller's one timeout covers both this send and any bounded response body.
        self.0
            .post(endpoint)
            .bearer_auth(assertion.as_jwt())
            .header(ACCEPT, accept)
            .header(CACHE_CONTROL, "no-store")
            .send()
            .await
            .map_err(PollTransportError::request)
    }
}

impl HostedApprovals {
    /// Register a locally recorded operation over HTTPS and obtain its hosted review link.
    /// Retry the same request with fresh authentication; do not extend its deadline.
    ///
    /// # Errors
    /// Refuses expired or foreign requests, a broker denial, or invalid transport or link data.
    pub async fn register(
        &self,
        request: &ApprovalRequest,
        now: ServerTime,
        http: &ApprovalHttp,
    ) -> Result<HostedLink, ApprovalError> {
        self.exchange(
            request,
            now,
            http,
            MachineCommand::Register,
            async |reply| Ok(hosted_link(reply, self.broker.poll_endpoint()).await?),
        )
        .await
    }

    /// Cancel the same request at the broker after cancelling the local operation.
    /// A fresh retry is harmless while the cancelled request is still unexpired.
    ///
    /// # Errors
    /// Refuses expired or foreign requests, unavailable approvals, and failed transport.
    pub async fn cancel(
        &self,
        request: &ApprovalRequest,
        now: ServerTime,
        http: &ApprovalHttp,
    ) -> Result<(), ApprovalError> {
        self.exchange(request, now, http, MachineCommand::Cancel, async |_| Ok(()))
            .await
    }

    /// Acknowledge the exact result after the local outcome has committed.
    /// Retry the same request and result with fresh authentication if the reply is lost.
    ///
    /// # Errors
    /// Refuses expired or foreign requests, invalid or unavailable results, and failed transport.
    pub async fn acknowledge(
        &self,
        request: &ApprovalRequest,
        result: ResultId,
        now: ServerTime,
        http: &ApprovalHttp,
    ) -> Result<(), ApprovalError> {
        if result.0.is_nil() {
            return Err(ApprovalError::RequestMismatch);
        }
        self.exchange(
            request,
            now,
            http,
            MachineCommand::Acknowledge(result),
            async |_| Ok(()),
        )
        .await
    }

    async fn exchange<T>(
        &self,
        request: &ApprovalRequest,
        now: ServerTime,
        http: &ApprovalHttp,
        command: MachineCommand,
        read: impl AsyncFnOnce(Response) -> Result<T, ApprovalError>,
    ) -> Result<T, ApprovalError> {
        self.check_workshop(request)?;
        let timeout = request.time_left(now).min(POLL_TIMEOUT);
        if timeout.is_zero() {
            return Err(ApprovalError::Expired);
        }
        let (operation, input, success, accept) = command.profile(request);
        let endpoint = operation.endpoint(self.broker.poll_endpoint());
        let assertion = self
            .key
            .assertion(operation, request, &endpoint, now, input)?;
        tokio::time::timeout(timeout, async {
            let response = http.post(endpoint, assertion, accept).await?;
            match response.status() {
                StatusCode::FORBIDDEN => Err(ApprovalError::BrokerDenied),
                status if status == success => read(response).await,
                status => Err(PollTransportError::UnexpectedStatus(status).into()),
            }
        })
        .await
        .map_err(ApprovalError::Timeout)?
    }
}

enum MachineCommand {
    Register,
    Cancel,
    Acknowledge(ResultId),
}

impl MachineCommand {
    fn profile(
        self,
        request: &ApprovalRequest,
    ) -> (
        InstallationOperation,
        Option<InstallationInput>,
        StatusCode,
        &'static str,
    ) {
        match self {
            Self::Register => (
                InstallationOperation::Start,
                Some(InstallationInput::Start {
                    origin: request.origin().as_str().to_owned(),
                    purpose: request.purpose(),
                    nonce: request.nonce(),
                    expires_at: request.expires_at(),
                }),
                StatusCode::OK,
                JSON_MEDIA_TYPE,
            ),
            Self::Cancel => (
                InstallationOperation::Cancel,
                None,
                StatusCode::NO_CONTENT,
                "*/*",
            ),
            Self::Acknowledge(result_id) => (
                InstallationOperation::Acknowledge,
                Some(InstallationInput::Acknowledge { result_id }),
                StatusCode::NO_CONTENT,
                "*/*",
            ),
        }
    }
}

async fn hosted_link(reply: Response, broker: &Url) -> Result<HostedLink, PollTransportError> {
    let body = read_body(reply, JSON_MEDIA_TYPE, MAX_LINK_BYTES).await?;
    let link: HostedLink = serde_json::from_slice(&body).map_err(PollTransportError::LinkJson)?;
    let handle = link
        .url
        .path()
        .strip_prefix(SHOW_PATH)
        .and_then(|path| path.strip_prefix('/'));
    let valid_handle = handle.is_some_and(|handle| {
        Uuid::parse_str(handle)
            .is_ok_and(|id| !id.is_nil() && id.hyphenated().to_string() == handle)
    });
    if !trusted_url(&link.url) || link.url.origin() != broker.origin() || !valid_handle {
        return Err(PollTransportError::InvalidLink);
    }
    if link.comparison_code.len() != COMPARISON_CODE_BYTES
        || !link
            .comparison_code
            .bytes()
            .all(|digit| digit.is_ascii_hexdigit() && !digit.is_ascii_lowercase())
    {
        return Err(PollTransportError::InvalidLink);
    }
    Ok(link)
}

async fn approved(reply: Response) -> Result<String, PollTransportError> {
    let body = read_body(reply, JWT_MEDIA_TYPE, MAX_ASSERTION_BYTES).await?;
    std::str::from_utf8(&body)
        .map(str::to_owned)
        .map_err(PollTransportError::Encoding)
}

async fn read_body(
    mut reply: Response,
    media_type: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, PollTransportError> {
    let mut types = reply.headers().get_all(CONTENT_TYPE).iter();
    let kind = types.next().and_then(|value| value.to_str().ok());
    if !kind.is_some_and(|kind| kind.eq_ignore_ascii_case(media_type)) || types.next().is_some() {
        return Err(PollTransportError::ContentType);
    }
    let mut body = Vec::new();
    while let Some(bytes) = reply.chunk().await.map_err(PollTransportError::request)? {
        if bytes.len() > max_bytes - body.len() {
            return Err(PollTransportError::ResponseTooLarge);
        }
        body.extend_from_slice(&bytes);
    }
    Ok(body)
}

/// An unsuccessful HTTP attempt; no variant stores a raw response or assertion.
#[derive(Error)]
pub enum PollTransportError {
    #[error("could not complete the broker HTTPS request")]
    Request(#[source] reqwest::Error),
    #[error("unexpected broker response status: {0}")]
    UnexpectedStatus(StatusCode),
    #[error("the broker reply does not have the expected content type")]
    ContentType,
    #[error("the broker approval body exceeds the size limit")]
    ResponseTooLarge,
    #[error("the broker approval body is not UTF-8")]
    Encoding(#[source] std::str::Utf8Error),
    #[error("the broker review link could not be decoded")]
    LinkJson(#[source] serde_json::Error),
    #[error("the broker reply did not contain a valid link on its configured HTTPS origin")]
    InvalidLink,
}

impl fmt::Debug for PollTransportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // A parsing source can describe an untrusted response value; do not log it by default.
        write!(formatter, "PollTransportError: {self}")
    }
}

impl PollTransportError {
    fn request(error: reqwest::Error) -> Self {
        Self::Request(error.without_url())
    }
}
