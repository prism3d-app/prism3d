//! The Workshop side of optional Prism3D Identity approval.
//!
//! The exchange stops at verified evidence. The `workshop` and `enrollment`
//! modules apply local authority; a broker approval is never itself a session.

pub mod broker;
pub mod deployment;
pub mod disconnect;
pub mod enrollment;
pub mod linking;
mod links;
mod outcomes;
mod provider;
mod request;
mod token;
mod transport;
pub mod workshop;

pub(crate) use links::retire_profile_approvals;
pub use provider::HostedProvider;
pub use request::{
    ApprovalPurpose, ApprovalRequest, BrowserProof, InstallationId, PairwiseSubject,
    PendingApproval, RequestId, ResultId, ServerTime, TabProof, WorkshopOrigin,
};
pub use token::{BrokerTrust, InstallationKey};
pub use transport::{ApprovalHttp, PollTransportError};

use std::fmt;
use std::time::Duration;

use chrono::{DateTime, Utc};
use thiserror::Error;
use url::Url;

use crate::Host;
use token::ResultClaims;

/// One attempt must not block until the entire approval window expires.
const POLL_TIMEOUT: Duration = Duration::from_secs(5);

fn configured(host: &Host) -> Option<&HostedApprovals> {
    host.hosted_approvals
        .as_deref()
        .filter(|client| client.origin.as_str() == host.public_url)
}

fn server_time(now: DateTime<Utc>) -> ServerTime {
    ServerTime::from_unix_seconds(u64::try_from(now.timestamp()).unwrap_or_default())
}

/// The workshop's registered identity and trust in one broker.
pub struct HostedApprovals {
    installation: InstallationId,
    origin: WorkshopOrigin,
    key: InstallationKey,
    broker: BrokerTrust,
}

impl HostedApprovals {
    /// Use an origin whose registration the broker has already verified.
    /// Neither parsing the origin nor constructing this client verifies its ownership.
    pub fn new(
        installation: InstallationId,
        origin: WorkshopOrigin,
        key: InstallationKey,
        broker: BrokerTrust,
    ) -> Self {
        Self {
            installation,
            origin,
            key,
            broker,
        }
    }

    /// Make a distinct pending request. Keep both proofs on the Workshop.
    ///
    /// # Errors
    /// Refuses a request with no time left under its parent deadline.
    pub fn start(
        &self,
        purpose: ApprovalPurpose,
        browser: &BrowserProof,
        tab: &TabProof,
        now: ServerTime,
        parent_deadline: Option<ServerTime>,
    ) -> Result<PendingApproval, ApprovalError> {
        let request = ApprovalRequest::new(
            self.installation,
            self.origin.clone(),
            purpose,
            now,
            parent_deadline,
        )?;
        Ok(PendingApproval::new(request, browser, tab))
    }

    /// Prepare a fresh authenticated poll without borrowing the pending operation across I/O.
    ///
    /// # Errors
    /// Refuses requests outside their window, no longer waiting, or not for this workshop.
    /// Also returns an error if the configured installation key cannot sign.
    pub fn poll(
        &self,
        pending: &PendingApproval,
        now: ServerTime,
    ) -> Result<OutboundPoll, ApprovalError> {
        pending.waiting_at(now)?;
        let request = pending.request();
        self.check_workshop(request)?;
        let assertion = self
            .key
            .poll_assertion(request, self.broker.poll_endpoint(), now)?;
        Ok(OutboundPoll {
            endpoint: self.broker.poll_endpoint().clone(),
            timeout: request.time_left(now).min(POLL_TIMEOUT),
            assertion,
        })
    }

    /// Verify the retrieved result and both local proofs before ending this pending operation.
    ///
    /// Call with server time sampled at this transition, never the time the poll began.
    /// This in-memory transition yields evidence once; it does not persist consumption.
    ///
    /// # Errors
    /// Refuses invalid, mismatched, expired, cancelled or already completed approvals.
    pub fn finish(
        &self,
        pending: &mut PendingApproval,
        result: RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
        now: ServerTime,
    ) -> Result<VerifiedApproval, ApprovalError> {
        let verified = self.verify(pending, &result, browser, tab, now)?;
        pending.end();
        Ok(verified)
    }

    fn verify(
        &self,
        pending: &PendingApproval,
        result: &RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
        now: ServerTime,
    ) -> Result<VerifiedApproval, ApprovalError> {
        pending.waiting_at(now)?;
        pending.check_browser(browser, tab)?;
        let request = pending.request();
        self.check_workshop(request)?;
        let claims = self.broker.verify(&result.0, self.installation)?;
        request.check_result(&claims, now)?;
        Ok(VerifiedApproval(claims))
    }

    pub(crate) fn issuer_for(&self, registration: uuid::Uuid, origin: &str) -> Option<&str> {
        (self.installation.uuid() == registration && self.origin.as_str() == origin)
            .then(|| self.broker.issuer())
    }

    fn check_workshop(&self, request: &ApprovalRequest) -> Result<(), ApprovalError> {
        if request.installation() != self.installation || request.origin() != &self.origin {
            return Err(ApprovalError::RequestMismatch);
        }
        Ok(())
    }
}

/// A single outbound attempt addressed only to the configured broker endpoint.
#[must_use]
pub struct OutboundPoll {
    endpoint: Url,
    timeout: Duration,
    assertion: PollAssertion,
}

impl OutboundPoll {
    /// Retrieve a broker reply by HTTPS from the pinned endpoint, without browser data.
    ///
    /// # Errors
    /// Returns transport failure, timeout or broker refusal. A waiting reply is not approval.
    pub async fn retrieve(
        self,
        transport: &ApprovalHttp,
    ) -> Result<Option<RetrievedApproval>, ApprovalError> {
        self.retrieve_with(async |endpoint, assertion| transport.poll(endpoint, assertion).await)
            .await
    }

    async fn retrieve_with(
        self,
        send: impl AsyncFnOnce(Url, PollAssertion) -> Result<PollReply, PollTransportError>,
    ) -> Result<Option<RetrievedApproval>, ApprovalError> {
        let response = tokio::time::timeout(self.timeout, send(self.endpoint, self.assertion))
            .await
            .map_err(ApprovalError::Timeout)??;
        match response {
            PollReply::Pending => Ok(None),
            PollReply::Approved(jwt) => Ok(Some(RetrievedApproval(jwt))),
            PollReply::Denied => Err(ApprovalError::BrokerDenied),
        }
    }
}

/// Short-lived client authentication; use it only for its assigned outbound attempt.
struct PollAssertion(String);

impl PollAssertion {
    /// Borrow the compact JWT for transport to the broker, never for logs or the browser.
    #[must_use]
    fn as_jwt(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for PollAssertion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PollAssertion")
            .finish_non_exhaustive()
    }
}

/// A transport reply. The signed body is untrusted until verified by the Workshop.
enum PollReply {
    Pending,
    Approved(String),
    Denied,
}

/// A result received by the outbound exchange, not yet verified.
#[must_use]
pub struct RetrievedApproval(String);

impl fmt::Debug for RetrievedApproval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RetrievedApproval")
            .finish_non_exhaustive()
    }
}

/// Verified evidence for one request, not a grant of membership or a browser session.
#[must_use]
pub struct VerifiedApproval(ResultClaims);

impl VerifiedApproval {
    /// The provider Identity verified for this approval, not a browser hint.
    #[must_use]
    pub fn provider(&self) -> HostedProvider {
        self.0.provider
    }

    /// The exact pinned broker issuer, not the upstream provider issuer.
    #[must_use]
    pub fn issuer(&self) -> &str {
        &self.0.iss
    }

    /// The installation that is allowed to use this evidence.
    #[must_use]
    pub fn installation(&self) -> InstallationId {
        self.0.aud
    }

    /// The opaque, installation-specific subject the pinned issuer verified.
    #[must_use]
    pub fn subject(&self) -> PairwiseSubject {
        self.0.sub
    }

    /// The purpose that was approved.
    #[must_use]
    pub fn purpose(&self) -> ApprovalPurpose {
        self.0.purpose
    }

    /// The request whose local operation may use this result.
    #[must_use]
    pub fn request_id(&self) -> RequestId {
        self.0.request_id
    }

    /// The unique result identifier for atomic consumption with any local outcome.
    #[must_use]
    pub fn result_id(&self) -> ResultId {
        self.0.jti
    }

    /// This evidence is no longer usable at or beyond this deadline.
    #[must_use]
    pub fn expires_at(&self) -> ServerTime {
        self.0.exp
    }

    /// Upstream authentication time, only when attested by Identity. Not a local freshness decision.
    #[must_use]
    pub fn authenticated_at(&self) -> Option<ServerTime> {
        self.0.auth_time
    }
}

impl fmt::Debug for VerifiedApproval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("VerifiedApproval")
            .finish_non_exhaustive()
    }
}

/// Refused approval or failed outbound attempt. Its rendered form omits token data.
#[derive(Error)]
pub enum ApprovalError {
    #[error("the approval is cancelled or completed")]
    Ended,
    #[error("the approval is outside its allowed time window")]
    Expired,
    #[error("the approval does not belong to this browser and tab")]
    BrowserMismatch,
    #[error("the approval does not match the pending operation")]
    RequestMismatch,
    #[error("the broker refused this approval")]
    BrokerDenied,
    #[error(transparent)]
    Transport(#[from] PollTransportError),
    #[error("the broker did not reply in time")]
    Timeout(#[source] tokio::time::error::Elapsed),
    #[error("the approval has an invalid header")]
    Header,
    #[error("the approval was signed under an unknown key ID")]
    UnknownKey,
    #[error("could not verify the approval assertion")]
    Unverified(#[source] jsonwebtoken::errors::Error),
    #[error("could not sign the installation assertion")]
    Signing(#[source] jsonwebtoken::errors::Error),
}

impl fmt::Debug for ApprovalError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // A parsing source can describe an untrusted claim value. Do not log it by default.
        write!(formatter, "ApprovalError: {self}")
    }
}

/// Invalid local trust input, detected before starting an exchange.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum TrustError {
    #[error("the workshop origin is not a URL")]
    WorkshopUrl(#[source] url::ParseError),
    #[error("the workshop must have one exact HTTPS origin on a hostname")]
    WorkshopOrigin,
    #[error("the pinned issuer and poll endpoint must be HTTPS on the same broker origin")]
    BrokerEndpoints,
    #[error("the installation needs a signing key with a valid key ID")]
    InstallationKey,
    #[error("the broker needs a nonempty set of verification keys with valid key IDs")]
    BrokerKeys,
}

#[cfg(test)]
mod tests;
