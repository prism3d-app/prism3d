use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{OriginalUri, State},
    response::IntoResponse,
};
use http::{HeaderMap, StatusCode, header};
use jsonwebtoken::{AlgorithmFamily, DecodingKey};
use prism3d_http::ApiResult;
use serde::Deserialize;
use url::Url;

use super::{Broker, BrokerHttpError, denied, store_error};
use crate::hosted_approval::{
    InstallationId, ServerTime,
    broker::{BrokerAction, BrokerAttempt, BrokerOutcome, RegisteredWorkshop},
    token::{POLL_LIFETIME, POLL_TYPE, PollClaims, assertion_key_id, token_policy, valid_key_id},
    transport::JWT_MEDIA_TYPE,
};

/// A verified installation with public keys supplied by the trusted broker registry.
pub struct InstallationRegistration {
    workshop: RegisteredWorkshop,
    keys: BTreeMap<String, DecodingKey>,
}

impl InstallationRegistration {
    /// Supply only registered verification keys for the installation and verified exact origin.
    ///
    /// # Errors
    /// Refuses nil IDs, empty key sets, invalid selectors and non-EC keys.
    pub fn new(
        workshop: RegisteredWorkshop,
        keys: BTreeMap<String, DecodingKey>,
    ) -> Result<Self, BrokerHttpError> {
        if workshop.installation.uuid().is_nil()
            || keys.is_empty()
            || keys
                .iter()
                .any(|(id, key)| !valid_key_id(id) || key.family() != AlgorithmFamily::Ec)
        {
            return Err(BrokerHttpError::Registration);
        }
        Ok(Self { workshop, keys })
    }
}

pub(super) struct Registrations(HashMap<InstallationId, InstallationRegistration>);

impl Registrations {
    pub(super) fn new(input: Vec<InstallationRegistration>) -> Result<Self, BrokerHttpError> {
        let mut values = HashMap::new();
        for entry in input {
            if values.insert(entry.workshop.installation, entry).is_some() {
                return Err(BrokerHttpError::Registration);
            }
        }
        Ok(Self(values))
    }

    pub(super) fn workshop(&self, id: InstallationId) -> Option<&RegisteredWorkshop> {
        self.0.get(&id).map(|entry| &entry.workshop)
    }

    fn authenticate(
        &self,
        jwt: &str,
        endpoint: &Url,
        now: ServerTime,
    ) -> Option<BrokerAttempt<'_>> {
        let key_id = assertion_key_id(jwt, POLL_TYPE).ok()?;
        // This value is only a lookup hint into the private registry. Do not trust any claim
        // before verifying the signature with that installation's exact registered key.
        let hint = jsonwebtoken::dangerous::insecure_decode_claims::<InstallationHint>(jwt).ok()?;
        let registration = self.0.get(&hint.iss)?;
        let key = registration.keys.get(&key_id)?;
        let policy = token_policy(&hint.iss.to_string(), endpoint.as_str());
        let claims = jsonwebtoken::decode::<PollClaims>(jwt, key, &policy)
            .ok()?
            .claims;
        if !claims.matches_installation(hint.iss, endpoint) || !claims.fresh_at(now) {
            return None;
        }
        Some(BrokerAttempt::verified(
            &registration.workshop,
            claims.request_id,
            BrokerAction::Poll,
            claims.jti,
            claims.exp,
        ))
    }
}

impl PollClaims {
    fn matches_installation(&self, installation: InstallationId, endpoint: &Url) -> bool {
        self.iss == installation && self.sub == installation && self.aud == endpoint.as_str()
    }

    fn fresh_at(&self, now: ServerTime) -> bool {
        self.iat <= now
            && now < self.exp
            && self.exp <= self.iat.after(POLL_LIFETIME)
            && !self.request_id.uuid().is_nil()
            && !self.jti.is_nil()
    }
}

#[derive(Deserialize)]
struct InstallationHint {
    iss: InstallationId,
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (scheme, jwt) = values.next()?.to_str().ok()?.split_once(' ')?;
    (values.next().is_none() && scheme.eq_ignore_ascii_case("bearer")).then_some(jwt)
}

pub(super) async fn poll(
    State(broker): State<Arc<Broker>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> ApiResult {
    if uri.query().is_some() || !body.is_ok_and(|bytes| bytes.is_empty()) {
        return Err(denied());
    }
    let attempt = bearer(&headers)
        .and_then(|jwt| {
            broker
                .registrations
                .authenticate(jwt, &broker.poll_endpoint, (broker.clock)())
        })
        .ok_or_else(denied)?;
    match broker
        .store
        .act(attempt, broker.clock.as_ref())
        .await
        .map_err(store_error)?
    {
        BrokerOutcome::Pending => Ok(StatusCode::ACCEPTED.into_response()),
        BrokerOutcome::Approved(jwt) => Ok((
            [(header::CONTENT_TYPE, JWT_MEDIA_TYPE)],
            jwt.as_jwt().to_owned(),
        )
            .into_response()),
        BrokerOutcome::Cancelled | BrokerOutcome::Acknowledged => Err(denied()),
    }
}
