//! Only a prepared Workshop poll can use this HTTPS transport.

use reqwest::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE};
use reqwest::{Client, ClientBuilder, Response, StatusCode, redirect, retry};
use thiserror::Error;
use url::Url;

use super::token::MAX_ASSERTION_BYTES;
use super::{PollAssertion, PollReply};

pub(super) const JWT_MEDIA_TYPE: &str = "application/jwt";

/// Dedicated HTTPS client for outbound approval polling, independent of direct providers.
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
        // The caller's one timeout covers both this send and the bounded response body.
        let reply = self
            .0
            .post(endpoint)
            .bearer_auth(assertion.as_jwt())
            .header(ACCEPT, JWT_MEDIA_TYPE)
            .header(CACHE_CONTROL, "no-store")
            .send()
            .await
            .map_err(PollTransportError::request)?;
        match reply.status() {
            StatusCode::ACCEPTED => Ok(PollReply::Pending),
            StatusCode::FORBIDDEN => Ok(PollReply::Denied),
            StatusCode::OK => approved(reply).await.map(PollReply::Approved),
            status => Err(PollTransportError::UnexpectedStatus(status)),
        }
    }
}

async fn approved(mut reply: Response) -> Result<String, PollTransportError> {
    let mut types = reply.headers().get_all(CONTENT_TYPE).iter();
    let kind = types.next().and_then(|value| value.to_str().ok());
    if !kind.is_some_and(|kind| kind.eq_ignore_ascii_case(JWT_MEDIA_TYPE)) || types.next().is_some()
    {
        return Err(PollTransportError::ContentType);
    }
    let mut body = Vec::new();
    while let Some(bytes) = reply.chunk().await.map_err(PollTransportError::request)? {
        if bytes.len() > MAX_ASSERTION_BYTES - body.len() {
            return Err(PollTransportError::ResponseTooLarge);
        }
        body.extend_from_slice(&bytes);
    }
    std::str::from_utf8(&body)
        .map(str::to_owned)
        .map_err(PollTransportError::Encoding)
}

/// An unsuccessful HTTP attempt; no variant stores a raw response or assertion.
#[derive(Debug, Error)]
pub enum PollTransportError {
    #[error("could not complete the broker HTTPS request")]
    Request(#[source] reqwest::Error),
    #[error("unexpected broker response status: {0}")]
    UnexpectedStatus(StatusCode),
    #[error("the broker approval has no single application/jwt content type")]
    ContentType,
    #[error("the broker approval body exceeds the size limit")]
    ResponseTooLarge,
    #[error("the broker approval body is not UTF-8")]
    Encoding(#[source] std::str::Utf8Error),
}

impl PollTransportError {
    fn request(error: reqwest::Error) -> Self {
        Self::Request(error.without_url())
    }
}
