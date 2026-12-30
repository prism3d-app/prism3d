use std::fmt;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::{Host, Url};
use uuid::Uuid;

use super::token::ResultClaims;
use super::{ApprovalError, TrustError};

/// A ceremony may last five minutes, or less if another local deadline comes first.
pub(super) const APPROVAL_WINDOW: Duration = Duration::from_secs(5 * 60);
/// The independently random byte count for each browser or tab proof.
const PROOF_BYTES: usize = 32;

/// A registered installation's opaque identifier, not its name or private address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct InstallationId(Uuid);

impl InstallationId {
    /// Take the identifier from the trusted site's installation registration.
    #[must_use]
    pub fn from_uuid(id: Uuid) -> Self {
        Self(id)
    }

    pub(super) fn uuid(self) -> Uuid {
        self.0
    }
}

impl fmt::Display for InstallationId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

/// An approval request's independent identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RequestId(pub(super) Uuid);

impl RequestId {
    /// Return the UUID carried on the approval exchange and in the broker store.
    #[must_use]
    pub fn uuid(self) -> Uuid {
        self.0
    }
}

/// A single result identifier assigned by the broker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ResultId(pub(super) Uuid);

/// An opaque account subject scoped to an installation by the broker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PairwiseSubject(pub(super) Uuid);

impl PairwiseSubject {
    /// Use the broker's opaque mapping for the account and installation.
    #[must_use]
    pub fn from_uuid(id: Uuid) -> Self {
        Self(id)
    }
}

/// Server time represented as integer seconds since the Unix epoch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ServerTime(u64);

impl ServerTime {
    /// Use the trusted server clock, never a timestamp supplied by a browser.
    #[must_use]
    pub fn from_unix_seconds(seconds: u64) -> Self {
        Self(seconds)
    }

    /// Return integer seconds for comparison with other trusted clocks.
    #[must_use]
    pub fn unix_seconds(self) -> u64 {
        self.0
    }

    pub(super) fn after(self, duration: Duration) -> Self {
        Self(self.0.saturating_add(duration.as_secs()))
    }
}

/// One exact Workshop HTTPS origin on a hostname. Syntax is not proof of registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct WorkshopOrigin(String);

impl WorkshopOrigin {
    /// Parse the browser's canonical serialized origin, with no path, IP or credentials.
    ///
    /// # Errors
    /// Refuses anything other than the exact HTTPS origin of a non-localhost domain.
    pub fn parse(value: &str) -> Result<Self, TrustError> {
        let url = Url::parse(value).map_err(TrustError::WorkshopUrl)?;
        if url.scheme() == "https"
            && url.origin().ascii_serialization() == value
            && matches!(url.host(), Some(Host::Domain(domain))
                if domain.contains('.') && !domain.ends_with('.') && !domain.ends_with(".localhost"))
        {
            Ok(Self(value.to_owned()))
        } else {
            Err(TrustError::WorkshopOrigin)
        }
    }

    /// Return the exact origin stored in the registration and sent in an approval.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// One approved action; proof for one action never authorizes another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalPurpose {
    Setup,
    Join,
    SignIn,
    Link,
}

/// The public portion of a Workshop's pending operation, sent outbound to Identity.
/// Do not include browser/tab proofs, local profile, invite, destination or grants.
#[derive(Clone, Serialize)]
pub struct ApprovalRequest {
    installation: InstallationId,
    origin: WorkshopOrigin,
    purpose: ApprovalPurpose,
    request_id: RequestId,
    nonce: Uuid,
    #[serde(skip)]
    started_at: ServerTime,
    expires_at: ServerTime,
}

impl ApprovalRequest {
    pub(super) fn new(
        installation: InstallationId,
        origin: WorkshopOrigin,
        purpose: ApprovalPurpose,
        now: ServerTime,
        parent_deadline: Option<ServerTime>,
    ) -> Result<Self, ApprovalError> {
        let max = now.after(APPROVAL_WINDOW);
        let expires_at = parent_deadline.map_or(max, |earlier| earlier.min(max));
        if now >= expires_at {
            return Err(ApprovalError::Expired);
        }
        Ok(Self {
            installation,
            origin,
            purpose,
            request_id: RequestId(Uuid::new_v4()),
            nonce: Uuid::new_v4(),
            started_at: now,
            expires_at,
        })
    }

    /// The installation the broker associates with this operation.
    #[must_use]
    pub fn installation(&self) -> InstallationId {
        self.installation
    }

    /// The exact origin to display and bind to the signed result.
    #[must_use]
    pub fn origin(&self) -> &WorkshopOrigin {
        &self.origin
    }

    /// The explicitly selected operation to confirm.
    #[must_use]
    pub fn purpose(&self) -> ApprovalPurpose {
        self.purpose
    }

    /// The identifier for outbound operations on this request.
    #[must_use]
    pub fn id(&self) -> RequestId {
        self.request_id
    }

    /// The request's absolute expiry, not extended on retry.
    #[must_use]
    pub fn expires_at(&self) -> ServerTime {
        self.expires_at
    }

    pub(super) fn started_at(&self) -> ServerTime {
        self.started_at
    }

    pub(super) fn nonce(&self) -> Uuid {
        self.nonce
    }

    pub(super) fn time_left(&self, now: ServerTime) -> Duration {
        Duration::from_secs(self.expires_at.0.saturating_sub(now.0))
    }

    pub(super) fn check_result(
        &self,
        claims: &ResultClaims,
        now: ServerTime,
    ) -> Result<(), ApprovalError> {
        if claims.request_id != self.request_id
            || claims.nonce != self.nonce
            || claims.origin != self.origin.0
            || claims.purpose != self.purpose
            || claims.sub.0.is_nil()
            || claims.jti.0.is_nil()
        {
            return Err(ApprovalError::RequestMismatch);
        }
        self.check_result_time(claims, now)
    }

    fn check_result_time(
        &self,
        claims: &ResultClaims,
        now: ServerTime,
    ) -> Result<(), ApprovalError> {
        if claims.iat < self.started_at
            || claims.iat > now
            || claims.exp <= now
            || claims.exp > self.expires_at
            || claims.auth_time.is_some_and(|time| time > claims.iat)
        {
            return Err(ApprovalError::Expired);
        }
        Ok(())
    }
}

/// The initiating browser's independent, host-only random proof.
pub struct BrowserProof([u8; PROOF_BYTES]);

impl BrowserProof {
    /// Decode a browser proof whose original bytes were generated by a secure RNG.
    #[must_use]
    pub fn from_bytes(bytes: [u8; PROOF_BYTES]) -> Self {
        Self(bytes)
    }
}

impl fmt::Debug for BrowserProof {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BrowserProof")
            .finish_non_exhaustive()
    }
}

/// Random proof kept by the initiating tab, separate from the browser cookie.
pub struct TabProof([u8; PROOF_BYTES]);

impl TabProof {
    /// Decode a tab proof whose original bytes were independently generated by a secure RNG.
    #[must_use]
    pub fn from_bytes(bytes: [u8; PROOF_BYTES]) -> Self {
        Self(bytes)
    }

    pub(crate) fn digest(&self) -> [u8; PROOF_BYTES] {
        Sha256::digest(self.0).into()
    }
}

impl fmt::Debug for TabProof {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("TabProof").finish_non_exhaustive()
    }
}

/// A single in-memory operation owned by the Workshop. It cannot be cloned or serialized.
#[must_use]
pub struct PendingApproval {
    request: ApprovalRequest,
    browser: [u8; PROOF_BYTES],
    tab: [u8; PROOF_BYTES],
    ended: bool,
}

impl PendingApproval {
    pub(super) fn new(request: ApprovalRequest, browser: &BrowserProof, tab: &TabProof) -> Self {
        Self {
            request,
            browser: Sha256::digest(browser.0).into(),
            tab: tab.digest(),
            ended: false,
        }
    }

    /// Read only the record suitable for sending to Identity.
    #[must_use]
    pub fn request(&self) -> &ApprovalRequest {
        &self.request
    }

    /// End a still-waiting operation locally, even if a poll is in flight.
    pub fn cancel(&mut self) {
        self.end();
    }

    pub(super) fn end(&mut self) {
        self.ended = true;
    }

    pub(super) fn waiting_at(&self, now: ServerTime) -> Result<(), ApprovalError> {
        if self.ended {
            return Err(ApprovalError::Ended);
        }
        if now < self.request.started_at || now >= self.request.expires_at {
            return Err(ApprovalError::Expired);
        }
        Ok(())
    }

    pub(super) fn check_browser(
        &self,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), ApprovalError> {
        let browser: [u8; PROOF_BYTES] = Sha256::digest(browser.0).into();
        let tab = tab.digest();
        if bool::from(self.browser.ct_eq(&browser) & self.tab.ct_eq(&tab)) {
            Ok(())
        } else {
            Err(ApprovalError::BrowserMismatch)
        }
    }

    /// Bind a database intent to the opaque process-owned operation without
    /// exposing either proof or resuming an unfinished request on restart.
    pub(super) fn binding_digest(&self) -> [u8; PROOF_BYTES] {
        Sha256::new()
            .chain_update(b"prism3d:hosted-workshop-intent:v1")
            .chain_update(self.request.id().uuid().as_bytes())
            .chain_update(self.request.nonce().as_bytes())
            .chain_update(self.request.started_at.unix_seconds().to_be_bytes())
            .chain_update(self.request.expires_at().unix_seconds().to_be_bytes())
            .chain_update(self.browser)
            .chain_update(self.tab)
            .finalize()
            .into()
    }
}

impl fmt::Debug for PendingApproval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PendingApproval")
            .finish_non_exhaustive()
    }
}
