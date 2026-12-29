use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    middleware::{self, Next},
    response::IntoResponse,
    routing::post,
};
use http::{HeaderMap, StatusCode, header};
use jsonwebtoken::{AlgorithmFamily, DecodingKey};
use prism3d_http::{ApiError, ApiResult};
use serde::Deserialize;
use url::Url;

use super::{Broker, BrokerHttpError, HostedLink, denied, store_error};
use crate::hosted_approval::{
    InstallationId, ServerTime,
    broker::{
        AssertionUse, Binding, BrokerAction, BrokerAttempt, BrokerOutcome, RegisteredWorkshop,
        RegistrationRequest,
    },
    token::{
        ASSERTION_LIFETIME, InstallationClaims, InstallationInput, InstallationOperation,
        assertion_key_id, token_policy, valid_key_id,
    },
    transport::JWT_MEDIA_TYPE,
};

/// A stalled upload or database wait must not keep a machine handler alive indefinitely.
const MACHINE_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) fn routes() -> Router<Arc<Broker>> {
    Router::new()
        .route(InstallationOperation::Start.path(), post(start))
        .route(InstallationOperation::Poll.path(), post(poll))
        .route(InstallationOperation::Cancel.path(), post(cancel))
        .route(InstallationOperation::Acknowledge.path(), post(acknowledge))
        .layer(middleware::from_fn(bounded))
}

async fn bounded(request: Request, next: Next) -> ApiResult {
    tokio::time::timeout(MACHINE_TIMEOUT, next.run(request))
        .await
        .map_err(|elapsed| {
            tracing::debug!(%elapsed, "hosted broker machine request timed out");
            ApiError::Status(StatusCode::REQUEST_TIMEOUT)
        })
}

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
        operation: InstallationOperation,
        endpoint: &Url,
        now: ServerTime,
    ) -> Option<(&RegisteredWorkshop, InstallationClaims)> {
        let key_id = assertion_key_id(jwt, operation.jwt_type()).ok()?;
        // This value is only a lookup hint into the private registry. Do not trust any claim
        // before verifying the signature with that installation's exact registered key.
        let hint = jsonwebtoken::dangerous::insecure_decode_claims::<InstallationHint>(jwt).ok()?;
        let registration = self.0.get(&hint.iss)?;
        let key = registration.keys.get(&key_id)?;
        let policy = token_policy(&hint.iss.to_string(), endpoint.as_str());
        let claims = jsonwebtoken::decode::<InstallationClaims>(jwt, key, &policy)
            .ok()?
            .claims;
        if !claims.matches_installation(hint.iss, endpoint) || !claims.fresh_at(now) {
            return None;
        }
        Some((&registration.workshop, claims))
    }
}

impl InstallationClaims {
    fn matches_installation(&self, installation: InstallationId, endpoint: &Url) -> bool {
        self.iss == installation && self.sub == installation && self.aud == endpoint.as_str()
    }

    fn fresh_at(&self, now: ServerTime) -> bool {
        self.iat <= now
            && now < self.exp
            && self.exp <= self.iat.after(ASSERTION_LIFETIME)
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

async fn authenticate(
    broker: &Broker,
    request: Request,
    operation: InstallationOperation,
) -> ApiResult<(&RegisteredWorkshop, InstallationClaims)> {
    let (parts, body) = request.into_parts();
    let jwt = bearer(&parts.headers).ok_or_else(denied)?;
    if parts.uri.query().is_some() || !to_bytes(body, 0).await.is_ok_and(|bytes| bytes.is_empty()) {
        return Err(denied());
    }
    let endpoint = operation.endpoint(&broker.poll_endpoint);
    broker
        .registrations
        .authenticate(jwt, operation, &endpoint, (broker.clock)())
        .ok_or_else(denied)
}

async fn start(State(broker): State<Arc<Broker>>, request: Request) -> ApiResult<Json<HostedLink>> {
    let (workshop, claims) = authenticate(&broker, request, InstallationOperation::Start).await?;
    let Some(InstallationInput::Start {
        origin,
        purpose,
        nonce,
        expires_at,
    }) = claims.input
    else {
        return Err(denied());
    };
    let request = RegistrationRequest {
        installation: claims.iss,
        origin: &origin,
        binding: Binding {
            request_id: claims.request_id,
            nonce,
            purpose,
        },
        expires_at,
    };
    let assertion = AssertionUse {
        id: claims.jti,
        expires_at: claims.exp,
    };
    broker
        .hosted_link(workshop, request, Some(assertion))
        .await
        .map(Json)
        .map_err(store_error)
}

async fn act(
    broker: &Broker,
    request: Request,
    operation: InstallationOperation,
) -> ApiResult<BrokerOutcome> {
    let (workshop, claims) = authenticate(broker, request, operation).await?;
    let action = match operation {
        InstallationOperation::Poll if claims.input.is_none() => BrokerAction::Poll,
        InstallationOperation::Cancel if claims.input.is_none() => BrokerAction::Cancel,
        InstallationOperation::Acknowledge => {
            let Some(InstallationInput::Acknowledge { result_id }) = claims.input else {
                return Err(denied());
            };
            if result_id.0.is_nil() {
                return Err(denied());
            }
            BrokerAction::Acknowledge(result_id)
        }
        InstallationOperation::Start
        | InstallationOperation::Poll
        | InstallationOperation::Cancel => {
            return Err(denied());
        }
    };
    let attempt =
        BrokerAttempt::verified(workshop, claims.request_id, action, claims.jti, claims.exp);
    broker
        .store
        .act(attempt, broker.clock.as_ref())
        .await
        .map_err(store_error)
}

async fn poll(State(broker): State<Arc<Broker>>, request: Request) -> ApiResult {
    match act(&broker, request, InstallationOperation::Poll).await? {
        BrokerOutcome::Pending => Ok(StatusCode::ACCEPTED.into_response()),
        BrokerOutcome::Approved(jwt) => Ok((
            [(header::CONTENT_TYPE, JWT_MEDIA_TYPE)],
            jwt.as_jwt().to_owned(),
        )
            .into_response()),
        BrokerOutcome::Cancelled | BrokerOutcome::Acknowledged => Err(denied()),
    }
}

async fn cancel(State(broker): State<Arc<Broker>>, request: Request) -> ApiResult<StatusCode> {
    match act(&broker, request, InstallationOperation::Cancel).await? {
        BrokerOutcome::Cancelled => Ok(StatusCode::NO_CONTENT),
        BrokerOutcome::Pending | BrokerOutcome::Approved(_) | BrokerOutcome::Acknowledged => {
            Err(denied())
        }
    }
}

async fn acknowledge(State(broker): State<Arc<Broker>>, request: Request) -> ApiResult<StatusCode> {
    match act(&broker, request, InstallationOperation::Acknowledge).await? {
        BrokerOutcome::Acknowledged => Ok(StatusCode::NO_CONTENT),
        BrokerOutcome::Pending | BrokerOutcome::Approved(_) | BrokerOutcome::Cancelled => {
            Err(denied())
        }
    }
}
