//! Signed assertions are separate from direct-provider ID tokens and Workshop cookies.

use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use jsonwebtoken::{Algorithm, AlgorithmFamily, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use super::broker::http::POLL_PATH;
use super::request::{
    ApprovalPurpose, ApprovalRequest, InstallationId, PairwiseSubject, RequestId, ResultId,
    ServerTime,
};
use super::{ApprovalError, PollAssertion, TrustError};

/// This profile has separate signing keys and types for each direction.
const ALGORITHM: Algorithm = Algorithm::ES256;
pub(super) const START_PATH: &str = "/approvals/start";
pub(super) const RESULT_TYPE: &str = "prism3d-approval-result+jwt";
/// Use fresh authentication for each attempt; no assertion is valid beyond its request.
pub(super) const ASSERTION_LIFETIME: Duration = Duration::from_secs(30);
/// Fixed claims and a P-256 signature fit comfortably in this compact-token limit.
pub(super) const MAX_ASSERTION_BYTES: usize = 4096;
/// A key label is an opaque bounded selector, not a URL.
const MAX_KEY_ID_BYTES: usize = 128;

#[derive(Clone, Copy)]
pub(super) enum InstallationOperation {
    Start,
    Poll,
    Cancel,
    Acknowledge,
}

impl InstallationOperation {
    pub(super) fn path(self) -> &'static str {
        match self {
            Self::Start => START_PATH,
            Self::Poll => POLL_PATH,
            Self::Cancel => "/approvals/cancel",
            Self::Acknowledge => "/approvals/acknowledge",
        }
    }

    pub(super) fn endpoint(self, broker: &Url) -> Url {
        let mut endpoint = broker.clone();
        endpoint.set_path(self.path());
        endpoint
    }

    pub(super) fn jwt_type(self) -> &'static str {
        match self {
            Self::Start => "prism3d-installation-start+jwt",
            Self::Poll => "prism3d-installation-poll+jwt",
            Self::Cancel => "prism3d-installation-cancel+jwt",
            Self::Acknowledge => "prism3d-installation-acknowledge+jwt",
        }
    }
}

/// Locally held key for outbound installation authentication; never a TLS or session key.
pub struct InstallationKey {
    key_id: String,
    key: EncodingKey,
}

impl InstallationKey {
    /// Associate a locally held EC key with its registered selector.
    ///
    /// # Errors
    /// Refuses a non-EC key or nonconforming key ID. Signing itself requires P-256.
    pub fn new(key_id: String, key: EncodingKey) -> Result<Self, TrustError> {
        if key.family() != AlgorithmFamily::Ec || !valid_key_id(&key_id) {
            return Err(TrustError::InstallationKey);
        }
        Ok(Self { key_id, key })
    }

    pub(super) fn poll_assertion(
        &self,
        request: &ApprovalRequest,
        endpoint: &Url,
        now: ServerTime,
    ) -> Result<PollAssertion, ApprovalError> {
        self.assertion(InstallationOperation::Poll, request, endpoint, now, None)
    }

    pub(super) fn assertion(
        &self,
        operation: InstallationOperation,
        request: &ApprovalRequest,
        endpoint: &Url,
        now: ServerTime,
        input: Option<InstallationInput>,
    ) -> Result<PollAssertion, ApprovalError> {
        let claims = InstallationClaims {
            iss: request.installation(),
            sub: request.installation(),
            aud: endpoint.as_str().to_owned(),
            request_id: request.id(),
            iat: now,
            exp: request.expires_at().min(now.after(ASSERTION_LIFETIME)),
            jti: Uuid::new_v4(),
            input,
        };
        jsonwebtoken::encode(
            &assertion_header(operation.jwt_type(), &self.key_id),
            &claims,
            &self.key,
        )
        .map(PollAssertion)
        .map_err(ApprovalError::Signing)
    }
}

impl fmt::Debug for InstallationKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("InstallationKey")
            .finish_non_exhaustive()
    }
}

/// The trusted broker identity, endpoint audience and verification key set.
/// Only a trusted configuration or key-refresh path may supply this input.
pub struct BrokerTrust {
    issuer: Url,
    poll_endpoint: Url,
    keys: BTreeMap<String, DecodingKey>,
}

impl BrokerTrust {
    /// Pin exact HTTPS identifiers and an already trusted key set.
    /// This type never discovers or refreshes keys using a token or browser input.
    ///
    /// # Errors
    /// Refuses inconsistent endpoints, an empty key set or incompatible key types or IDs.
    pub fn new(
        issuer: Url,
        poll_endpoint: Url,
        keys: BTreeMap<String, DecodingKey>,
    ) -> Result<Self, TrustError> {
        if !trusted_url(&issuer)
            || !trusted_url(&poll_endpoint)
            || issuer.origin() != poll_endpoint.origin()
        {
            return Err(TrustError::BrokerEndpoints);
        }
        if keys.is_empty()
            || keys
                .iter()
                .any(|(id, key)| !valid_key_id(id) || key.family() != AlgorithmFamily::Ec)
        {
            return Err(TrustError::BrokerKeys);
        }
        Ok(Self {
            issuer,
            poll_endpoint,
            keys,
        })
    }

    pub(super) fn poll_endpoint(&self) -> &Url {
        &self.poll_endpoint
    }

    pub(super) fn issuer(&self) -> &str {
        self.issuer.as_str()
    }

    pub(super) fn verify(
        &self,
        token: &str,
        installation: InstallationId,
    ) -> Result<ResultClaims, ApprovalError> {
        let key_id = assertion_key_id(token, RESULT_TYPE)?;
        let key = self.keys.get(&key_id).ok_or(ApprovalError::UnknownKey)?;
        let policy = token_policy(self.issuer.as_str(), installation);
        jsonwebtoken::decode(token, key, &policy)
            .map(|data| data.claims)
            .map_err(ApprovalError::Unverified)
    }
}

pub(super) fn trusted_url(url: &Url) -> bool {
    url.scheme() == "https"
        && matches!(url.host(), Some(url::Host::Domain(_)))
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(super) fn valid_key_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_KEY_ID_BYTES
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(super) fn assertion_header(kind: &str, key_id: &str) -> Header {
    let mut header = Header::new(ALGORITHM);
    header.typ = Some(kind.to_owned());
    header.kid = Some(key_id.to_owned());
    header
}

pub(super) fn assertion_key_id(token: &str, kind: &str) -> Result<String, ApprovalError> {
    if token.len() > MAX_ASSERTION_BYTES {
        return Err(ApprovalError::Header);
    }
    let header = jsonwebtoken::decode_header(token).map_err(ApprovalError::Unverified)?;
    let id = header.kid.as_deref().ok_or(ApprovalError::Header)?;
    // A header must not carry any key material, key URL, critical extension or other profile.
    if !valid_key_id(id) || header != assertion_header(kind, id) {
        return Err(ApprovalError::Header);
    }
    Ok(id.to_owned())
}

pub(super) fn token_policy(issuer: &str, audience: impl ToString) -> Validation {
    let mut policy = Validation::new(ALGORITHM);
    policy.set_required_spec_claims(&["iss", "aud", "sub", "exp"]);
    policy.set_issuer(&[issuer]);
    policy.set_audience(&[audience]);
    // The pending operation enforces the deadline with its own fresh server time,
    // without the JWT library's default wall clock and leeway.
    policy.validate_exp = false;
    policy
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InstallationClaims {
    pub iss: InstallationId,
    pub sub: InstallationId,
    pub aud: String,
    pub request_id: RequestId,
    pub iat: ServerTime,
    pub exp: ServerTime,
    pub jti: Uuid,
    #[serde(
        default,
        deserialize_with = "present_input",
        skip_serializing_if = "Option::is_none"
    )]
    pub input: Option<InstallationInput>,
}

// Poll and cancel have no operation input, not even a null field.
fn present_input<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<InstallationInput>, D::Error> {
    InstallationInput::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum InstallationInput {
    Start {
        origin: String,
        purpose: ApprovalPurpose,
        nonce: Uuid,
        expires_at: ServerTime,
    },
    Acknowledge {
        result_id: ResultId,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResultClaims {
    pub iss: String,
    pub aud: InstallationId,
    pub sub: PairwiseSubject,
    pub provider: super::HostedProvider,
    pub request_id: RequestId,
    pub nonce: Uuid,
    pub origin: String,
    pub purpose: ApprovalPurpose,
    pub iat: ServerTime,
    pub exp: ServerTime,
    pub jti: ResultId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_time: Option<ServerTime>,
}
