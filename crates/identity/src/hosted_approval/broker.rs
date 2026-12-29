//! Private Prism3D Identity approval state, independent of the Workshop database.
//!
//! The store begins after caller authentication and verified origin lookup,
//! or after explicit hosted confirmation. `http` implements those checks at the wire boundary.

mod ceremony;
pub mod http;
mod store;

use std::fmt;

use jsonwebtoken::{AlgorithmFamily, EncodingKey};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use thiserror::Error;
use url::Url;
use uuid::Uuid;

use super::token::{
    MAX_ASSERTION_BYTES, RESULT_TYPE, ResultClaims, assertion_header, trusted_url, valid_key_id,
};
use super::{
    ApprovalPurpose, ApprovalRequest, InstallationId, PairwiseSubject, RequestId, ResultId,
    ServerTime, WorkshopOrigin,
};

/// The registered installation and exact origin resolved by the caller's authentication.
#[derive(Clone)]
pub struct RegisteredWorkshop {
    installation: InstallationId,
    origin: WorkshopOrigin,
}

impl RegisteredWorkshop {
    /// Supply a current, verified registration from the broker's trusted registry.
    /// This constructor parses no browser or network identity.
    #[must_use]
    pub fn verified(installation: InstallationId, origin: WorkshopOrigin) -> Self {
        Self {
            installation,
            origin,
        }
    }

    fn request_key(&self, request: RequestId) -> StoredRequestId {
        // A caller-chosen wire ID must not collide with (or reveal) another registration's row.
        let namespace = Uuid::new_v5(&self.installation.uuid(), self.origin.as_str().as_bytes());
        StoredRequestId(Uuid::new_v5(&namespace, request.uuid().as_bytes()))
    }
}

/// Private database key shared by a request and its hosted ceremonies.
#[derive(Clone, Copy, sqlx::Type)]
#[sqlx(transparent)]
struct StoredRequestId(Uuid);

/// The operation allowed by the authenticated assertion's exact endpoint audience.
#[derive(Clone, Copy)]
pub enum BrokerAction {
    Poll,
    Cancel,
    Acknowledge(ResultId),
}

/// One already-authenticated request. The store independently enforces its expiry and single use.
pub struct BrokerAttempt<'a> {
    workshop: &'a RegisteredWorkshop,
    request: RequestId,
    action: BrokerAction,
    assertion: AssertionUse,
}

/// A one-use receipt shared by every operation under the same registration.
#[derive(Clone, Copy)]
struct AssertionUse {
    id: Uuid,
    expires_at: ServerTime,
}

impl<'a> BrokerAttempt<'a> {
    /// Supply only verified client assertions, including the bound request and action.
    /// This type does not replace signature, endpoint audience or registration verification.
    #[must_use]
    pub fn verified(
        workshop: &'a RegisteredWorkshop,
        request: RequestId,
        action: BrokerAction,
        assertion_id: Uuid,
        expires_at: ServerTime,
    ) -> Self {
        Self {
            workshop,
            request,
            action,
            assertion: AssertionUse {
                id: assertion_id,
                expires_at,
            },
        }
    }
}

/// Evidence of explicit hosted confirmation for one request and its installation-specific subject.
pub struct ConfirmedIdentity<'a> {
    workshop: &'a RegisteredWorkshop,
    request: RequestId,
    subject: PairwiseSubject,
    provider: super::HostedProvider,
    authenticated_at: Option<ServerTime>,
}

impl<'a> ConfirmedIdentity<'a> {
    /// Supply the broker-mapped subject only after provider verification and explicit confirmation.
    /// `authenticated_at` must be absent when the provider did not attest an authentication time.
    #[must_use]
    pub fn verified(
        workshop: &'a RegisteredWorkshop,
        request: RequestId,
        subject: PairwiseSubject,
        provider: super::HostedProvider,
        authenticated_at: Option<ServerTime>,
    ) -> Self {
        Self {
            workshop,
            request,
            subject,
            provider,
            authenticated_at,
        }
    }
}

/// The broker's dedicated ES256 result signer, not an upstream or installation key.
pub struct ApprovalSigner {
    issuer: Url,
    key_id: String,
    key: EncodingKey,
}

impl ApprovalSigner {
    /// Use the broker's pinned issuer and key under the approval-result profile.
    ///
    /// # Errors
    /// Refuses an untrusted issuer form, a non-EC key or an invalid key ID.
    pub fn new(issuer: Url, key_id: String, key: EncodingKey) -> Result<Self, BrokerStoreError> {
        if !trusted_url(&issuer) || !valid_key_id(&key_id) || key.family() != AlgorithmFamily::Ec {
            return Err(BrokerStoreError::InvalidSigner);
        }
        Ok(Self {
            issuer,
            key_id,
            key,
        })
    }

    fn sign(&self, claims: &ResultClaims) -> Result<String, BrokerStoreError> {
        let header = assertion_header(RESULT_TYPE, &self.key_id);
        let assertion =
            jsonwebtoken::encode(&header, claims, &self.key).map_err(BrokerStoreError::Signing)?;
        if assertion.len() > MAX_ASSERTION_BYTES {
            return Err(BrokerStoreError::InvalidSigner);
        }
        Ok(assertion)
    }
}

impl fmt::Debug for ApprovalSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ApprovalSigner").finish_non_exhaustive()
    }
}

/// A signed, unexpired result retrieved by the authenticating installation.
pub struct BrokerAssertion(String);

impl BrokerAssertion {
    /// Borrow the assertion for the outbound exchange response, not for logging.
    #[must_use]
    pub fn as_jwt(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for BrokerAssertion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BrokerAssertion").finish_non_exhaustive()
    }
}

/// The committed outcome of a single broker attempt.
#[derive(Debug)]
pub enum BrokerOutcome {
    Pending,
    Approved(BrokerAssertion),
    Cancelled,
    Acknowledged,
}

/// The broker's durable SQLite proof store, used with its own database only.
pub struct BrokerStore {
    pool: SqlitePool,
}

impl BrokerStore {
    /// Open or initialize a separate owner database from a broker-owned pool.
    ///
    /// The broker must supply a private persistent file and bound database waits.
    ///
    /// # Errors
    /// Refuses a transient database, a different owner or schema version, and storage errors.
    pub async fn open(pool: SqlitePool) -> Result<Self, BrokerStoreError> {
        store::initialize(&pool).await?;
        Ok(Self { pool })
    }

    /// Record the request under the authenticated installation and exact origin.
    /// An identical retry preserves the original record and expiry.
    ///
    /// # Errors
    /// Refuses expired requests, a wrong origin or installation, and conflicting retries.
    pub async fn register(
        &self,
        workshop: &RegisteredWorkshop,
        request: &ApprovalRequest,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<(), BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        store::register(&mut tx, workshop, &request.into(), clock()).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Save exactly one signed result after the broker has explicitly confirmed the request.
    ///
    /// # Errors
    /// Refuses unknown, ended, expired or already confirmed requests, or invalid evidence.
    pub async fn confirm(
        &self,
        identity: ConfirmedIdentity<'_>,
        signer: &ApprovalSigner,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<ResultId, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = clock();
        let key = identity.workshop.request_key(identity.request);
        let row = store::find(&mut tx, identity.workshop, key, now)
            .await?
            .ok_or(BrokerStoreError::Unavailable)?;
        if row.state != store::State::Pending {
            return Err(BrokerStoreError::Unavailable);
        }
        let (result, assertion) = confirmed_result(&identity, signer, &row, now)?;
        store::confirm(&mut tx, key, result, assertion).await?;
        tx.commit().await?;
        Ok(result)
    }

    /// Record one authenticated poll, cancellation or acknowledgement and return the outcome.
    /// The replay receipt is committed even if the approval itself is unavailable.
    ///
    /// # Errors
    /// Refuses expired/replayed client assertions and unavailable requests, or reports a storage error.
    pub async fn act(
        &self,
        attempt: BrokerAttempt<'_>,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<BrokerOutcome, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = clock();
        store::claim(&mut tx, attempt.workshop, attempt.assertion, now).await?;
        let outcome = store::act(&mut tx, &attempt, now).await?;
        tx.commit().await?;
        outcome.ok_or(BrokerStoreError::Unavailable)
    }
}

fn confirmed_result(
    identity: &ConfirmedIdentity<'_>,
    signer: &ApprovalSigner,
    row: &store::Row,
    now: ServerTime,
) -> Result<(ResultId, String), BrokerStoreError> {
    if identity.subject.0.is_nil() || identity.authenticated_at.is_some_and(|at| at > now) {
        return Err(BrokerStoreError::InvalidEvidence);
    }
    let result_id = ResultId(Uuid::new_v4());
    let claims = ResultClaims {
        iss: signer.issuer.as_str().to_owned(),
        aud: identity.workshop.installation,
        sub: identity.subject,
        provider: identity.provider,
        request_id: identity.request,
        nonce: row.binding.nonce,
        origin: identity.workshop.origin.as_str().to_owned(),
        purpose: row.binding.purpose,
        iat: now,
        exp: row.deadline()?,
        jti: result_id,
        auth_time: identity.authenticated_at,
    };
    Ok((result_id, signer.sign(&claims)?))
}

struct RegistrationRequest<'a> {
    installation: InstallationId,
    origin: &'a str,
    binding: Binding,
    expires_at: ServerTime,
}

impl<'a> From<&'a ApprovalRequest> for RegistrationRequest<'a> {
    fn from(request: &'a ApprovalRequest) -> Self {
        Self {
            installation: request.installation(),
            origin: request.origin().as_str(),
            binding: Binding {
                request_id: request.id(),
                nonce: request.nonce(),
                purpose: request.purpose(),
            },
            expires_at: request.expires_at(),
        }
    }
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Binding {
    request_id: RequestId,
    nonce: Uuid,
    purpose: ApprovalPurpose,
}

/// Broker persistence errors contain no assertion, browser credentials or provider data.
#[derive(Debug, Error)]
pub enum BrokerStoreError {
    #[error("not a supported persistent broker database")]
    DatabaseOwner,
    #[error("broker database error")]
    Database(#[from] sqlx::Error),
    #[error("broker schema migration failed")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("could not serialize a broker request binding")]
    Encoding(#[from] serde_json::Error),
    #[error("broker timestamp is outside the storage range")]
    Time(#[from] std::num::TryFromIntError),
    #[error("broker signer configuration is invalid")]
    InvalidSigner,
    #[error("could not sign a broker result")]
    Signing(#[source] jsonwebtoken::errors::Error),
    #[error("the broker has no approval available for this operation")]
    Unavailable,
    #[error("the broker client assertion has expired or is invalid")]
    InvalidAssertion,
    #[error("the broker already used this installation assertion")]
    Replay,
    #[error("invalid confirmed provider evidence")]
    InvalidEvidence,
    #[error("stored workshop origin is invalid")]
    StoredOrigin(#[source] super::TrustError),
    #[error("too many provider attempts for the approval")]
    AttemptLimit,
}

#[cfg(test)]
mod tests;
