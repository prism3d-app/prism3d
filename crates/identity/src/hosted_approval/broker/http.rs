//! Axum routes for a dedicated HTTPS Identity origin. No routes enroll installations or admit users.

mod browser;
mod installation;
mod providers;

use std::sync::Arc;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    middleware,
    response::Response,
    routing::{get, post},
};
use http::{HeaderValue, header};
use thiserror::Error;
use url::Url;

use super::{
    ApprovalRequest, ApprovalSigner, BrokerStore, BrokerStoreError, RegisteredWorkshop, ServerTime,
};
use installation::Registrations;
use providers::Providers;

pub use installation::InstallationRegistration;

/// The fixed Workshop poll endpoint path on the broker's configured origin.
pub const POLL_PATH: &str = "/approvals/poll";
const SHOW_PATH: &str = "/approvals/show";
const START_PATH: &str = "/approvals/start";
const CONFIRM_PATH: &str = "/approvals/confirm";
const CALLBACK_PATH: &str = "/approvals/callback";
const MAX_FORM_BYTES: usize = 256;

/// Secrets for a trusted hosted-web provider registration, never a Workshop registration.
pub struct ProviderClient {
    client_id: String,
    client_secret: String,
}

impl ProviderClient {
    /// Take the provider's client credentials from private broker configuration.
    #[must_use]
    pub fn new(client_id: String, client_secret: String) -> Self {
        Self {
            client_id,
            client_secret,
        }
    }
}

impl std::fmt::Debug for ProviderClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderClient").finish_non_exhaustive()
    }
}

/// Startup configuration of the independent Identity HTTP router.
pub struct BrokerHttp {
    state: Arc<Broker>,
}

struct Broker {
    store: BrokerStore,
    signer: ApprovalSigner,
    registrations: Registrations,
    poll_endpoint: Url,
    origin: String,
    providers: Providers,
    clock: Box<dyn Fn() -> ServerTime + Send + Sync>,
}

/// Hosted comparison details, safe to show to the initiating Workshop tab.
pub struct HostedLink {
    /// An opaque public invitation to verify online, not a redemption credential.
    pub url: Url,
    /// Compare this value in both tabs before approving.
    pub comparison_code: String,
}

impl BrokerHttp {
    /// Build the hosted connector with checked, already-verified registrations.
    ///
    /// `store` is the broker's private file. The router must only be reachable via
    /// the configured HTTPS origin; do not mount it on a Workshop or log HTTP credentials.
    ///
    /// # Errors
    /// Refuses malformed configuration and returns failures initializing the provider client.
    pub fn new(
        store: BrokerStore,
        signer: ApprovalSigner,
        registrations: Vec<InstallationRegistration>,
        google: ProviderClient,
        github: ProviderClient,
        clock: impl Fn() -> ServerTime + Send + Sync + 'static,
    ) -> Result<Self, BrokerHttpError> {
        Self::with_providers(
            store,
            signer,
            registrations,
            Providers::new(google, github)?,
            clock,
        )
    }

    fn with_providers(
        store: BrokerStore,
        signer: ApprovalSigner,
        registrations: Vec<InstallationRegistration>,
        providers: Providers,
        clock: impl Fn() -> ServerTime + Send + Sync + 'static,
    ) -> Result<Self, BrokerHttpError> {
        let origin = signer.issuer.origin().ascii_serialization();
        let mut poll_endpoint = signer.issuer.clone();
        poll_endpoint.set_path(POLL_PATH);
        Ok(Self {
            state: Arc::new(Broker {
                store,
                signer,
                registrations: Registrations::new(registrations)?,
                providers,
                poll_endpoint,
                origin,
                clock: Box::new(clock),
            }),
        })
    }

    /// The exact HTTPS audience and URL used by the Workshop's shipped poll client.
    #[must_use]
    pub fn poll_endpoint(&self) -> &Url {
        &self.state.poll_endpoint
    }

    /// Mount the hosted browser and machine exchange routes on the dedicated Identity origin.
    pub fn router(&self) -> Router {
        Router::new()
            .route(
                POLL_PATH,
                post(installation::poll).layer(DefaultBodyLimit::max(0)),
            )
            .route(&format!("{SHOW_PATH}/{{handle}}"), get(browser::show))
            .route(
                &format!("{START_PATH}/{{handle}}/{{provider}}"),
                post(browser::start),
            )
            .route(&format!("{CALLBACK_PATH}/google"), get(browser::google))
            .route(&format!("{CALLBACK_PATH}/github"), get(browser::github))
            .route(
                &format!("{CONFIRM_PATH}/{{handle}}/{{attempt}}"),
                get(browser::review).post(browser::confirm),
            )
            .layer(DefaultBodyLimit::max(MAX_FORM_BYTES))
            .layer(middleware::map_response(private_response))
            .with_state(Arc::clone(&self.state))
    }

    /// Register a pending request using the Workshop identity authenticated by the calling
    /// provisioning/exchange connector. The authenticated identity must not come from the body.
    ///
    /// This deliberately is not an HTTP endpoint; the shipped Workshop wire contract authenticates
    /// polls only. An identical retry returns the same link and does not extend its lifetime.
    ///
    /// # Errors
    /// Refuses unknown registrations, wrong origin, expired or conflicting requests.
    pub async fn register(
        &self,
        authenticated: &RegisteredWorkshop,
        request: &ApprovalRequest,
    ) -> Result<HostedLink, BrokerStoreError> {
        let current = self
            .state
            .registrations
            .workshop(authenticated.installation)
            .filter(|registration| registration.origin == authenticated.origin)
            .ok_or(BrokerStoreError::Unavailable)?;
        let link = self
            .state
            .store
            .register_link(current, request, self.state.clock.as_ref())
            .await?;
        let mut url = self.state.poll_endpoint.clone();
        url.set_path(&format!("{SHOW_PATH}/{}", link.handle));
        Ok(HostedLink {
            url,
            comparison_code: link.comparison_code,
        })
    }
}

async fn private_response(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com https://github.com",
    ));
    response
}

/// Invalid trusted inputs to the hosted HTTP connector.
#[derive(Debug, Error)]
pub enum BrokerHttpError {
    #[error("could not construct a fixed HTTPS endpoint")]
    Endpoint(#[from] url::ParseError),
    #[error("invalid or duplicated verified installation registration")]
    Registration,
    #[error("missing hosted provider credentials")]
    ProviderCredentials,
    #[error("could not initialize hosted provider HTTPS client")]
    ProviderHttp(#[source] reqwest::Error),
}

use prism3d_http::ApiError;

fn denied() -> ApiError {
    ApiError::Status(http::StatusCode::FORBIDDEN)
}

fn store_error(error: BrokerStoreError) -> ApiError {
    match error {
        BrokerStoreError::InvalidAssertion
        | BrokerStoreError::Unavailable
        | BrokerStoreError::Replay => denied(),
        BrokerStoreError::AttemptLimit => ApiError::Status(http::StatusCode::TOO_MANY_REQUESTS),
        error @ (BrokerStoreError::DatabaseOwner
        | BrokerStoreError::Database(_)
        | BrokerStoreError::Migration(_)
        | BrokerStoreError::Encoding(_)
        | BrokerStoreError::Time(_)
        | BrokerStoreError::InvalidSigner
        | BrokerStoreError::Signing(_)
        | BrokerStoreError::InvalidEvidence
        | BrokerStoreError::StoredOrigin(_)) => {
            ApiError::internal("hosted approval operation", error)
        }
    }
}

#[cfg(test)]
mod tests;
