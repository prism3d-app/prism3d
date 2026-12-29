//! The broker's dedicated web registrations. Endpoints cannot be chosen by a request.

mod google;

use std::{num::NonZeroU64, time::Duration};

use reqwest::{Client, Response, header};
use serde::{Deserialize, de::DeserializeOwned};
use thiserror::Error;
use url::Url;
use uuid::Uuid;

use super::{BrokerHttpError, ProviderClient};
use crate::hosted_approval::{
    ServerTime,
    broker::ceremony::{Challenge, Provider, ProviderIdentity},
    transport::ApprovalHttp,
};

const TIMEOUT: Duration = Duration::from_secs(5);
/// Plenty for a provider key set, ID token or authenticated GitHub `/user` response.
const MAX_PROVIDER_RESPONSE_BYTES: usize = 64 * 1024;

pub(super) struct Providers {
    http: Client,
    google: WebClient,
    github: WebClient,
    google_keys: Url,
    github_user: Url,
}

struct WebClient {
    credentials: ProviderClient,
    authorize: Url,
    token: Url,
}

impl Providers {
    pub(super) fn new(
        google: ProviderClient,
        github: ProviderClient,
    ) -> Result<Self, BrokerHttpError> {
        let http = ApprovalHttp::builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(BrokerHttpError::ProviderHttp)?;
        Ok(Self {
            http,
            google: WebClient::new(
                google,
                "https://accounts.google.com/o/oauth2/v2/auth",
                "https://oauth2.googleapis.com/token",
            )?,
            github: WebClient::new(
                github,
                "https://github.com/login/oauth/authorize",
                "https://github.com/login/oauth/access_token",
            )?,
            google_keys: Url::parse("https://www.googleapis.com/oauth2/v3/certs")?,
            github_user: Url::parse("https://api.github.com/user")?,
        })
    }

    fn client(&self, provider: Provider) -> &WebClient {
        match provider {
            Provider::Google => &self.google,
            Provider::Github => &self.github,
        }
    }

    pub(super) fn authorize(
        &self,
        provider: Provider,
        callback: &Url,
        state: Uuid,
        challenge: &Challenge,
    ) -> Url {
        let client = self.client(provider);
        let mut url = client.authorize.clone();
        let mut query = url.query_pairs_mut();
        query.extend_pairs([
            ("response_type", "code"),
            ("client_id", client.credentials.client_id.as_str()),
            ("redirect_uri", callback.as_str()),
            ("state", &state.to_string()),
            ("code_challenge", &challenge.s256()),
            ("code_challenge_method", "S256"),
            ("prompt", "select_account"),
        ]);
        match provider {
            Provider::Google => {
                query
                    .append_pair("scope", "openid profile")
                    .append_pair("nonce", &challenge.nonce);
            }
            Provider::Github => {
                query.append_pair("scope", "");
            }
        }
        drop(query);
        url
    }

    pub(super) async fn exchange(
        &self,
        provider: Provider,
        callback: &Url,
        code: &str,
        challenge: &Challenge,
        clock: &(dyn Fn() -> ServerTime + Sync),
    ) -> Result<ProviderIdentity, ProviderError> {
        let client = self.client(provider);
        let response = self
            .http
            .post(client.token.clone())
            .header(header::ACCEPT, "application/json")
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", client.credentials.client_id.as_str()),
                ("client_secret", client.credentials.client_secret.as_str()),
                ("redirect_uri", callback.as_str()),
                ("code", code),
                ("code_verifier", &challenge.verifier),
            ])
            .send()
            .await?;
        match provider {
            Provider::Google => self.google_identity(response, challenge, clock).await,
            Provider::Github => self.github_identity(response).await,
        }
    }

    async fn github_identity(&self, response: Response) -> Result<ProviderIdentity, ProviderError> {
        let token: GithubToken = json(response).await?;
        if !token.token_type.eq_ignore_ascii_case("bearer")
            || !token.scope.is_empty()
            || token.access_token.is_empty()
        {
            return Err(ProviderError::Rejected);
        }
        let response = self
            .http
            .get(self.github_user.clone())
            .header(header::ACCEPT, "application/vnd.github+json")
            .header(header::USER_AGENT, "prism3d-identity")
            .bearer_auth(token.access_token)
            .send()
            .await?;
        let user: GithubUser = json(response).await?;
        Ok(ProviderIdentity::Github(user.id))
    }
}

impl WebClient {
    fn new(
        credentials: ProviderClient,
        authorize: &str,
        token: &str,
    ) -> Result<Self, BrokerHttpError> {
        if credentials.client_id.is_empty() || credentials.client_secret.is_empty() {
            return Err(BrokerHttpError::ProviderCredentials);
        }
        Ok(Self {
            credentials,
            authorize: Url::parse(authorize)?,
            token: Url::parse(token)?,
        })
    }
}

#[derive(Deserialize)]
struct GithubToken {
    access_token: String,
    token_type: String,
    scope: String,
}

#[derive(Deserialize)]
struct GithubUser {
    id: NonZeroU64,
}

async fn json<T: DeserializeOwned>(mut response: Response) -> Result<T, ProviderError> {
    if !response.status().is_success() {
        return Err(ProviderError::Status(response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > MAX_PROVIDER_RESPONSE_BYTES - body.len() {
            return Err(ProviderError::ResponseLimit);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&body)?)
}

#[derive(Error)]
pub(super) enum ProviderError {
    #[error("hosted provider rejected the identity")]
    Rejected,
    #[error("hosted provider request failed")]
    Http(#[from] reqwest::Error),
    #[error("hosted provider returned status {0}")]
    Status(reqwest::StatusCode),
    #[error("hosted provider response exceeded the limit")]
    ResponseLimit,
    #[error("hosted provider returned malformed JSON")]
    Json(#[from] serde_json::Error),
    #[error("hosted provider token verification failed")]
    Jwt(#[from] jsonwebtoken::errors::Error),
}

impl std::fmt::Debug for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Upstream errors may quote a token or subject. Do not include their cause here.
        write!(f, "{self}")
    }
}

#[cfg(test)]
impl Providers {
    pub(super) fn disposable(http: Client, base: &Url) -> Self {
        let client = |provider: &str| WebClient {
            credentials: ProviderClient::new(format!("{provider}-fixture"), "fixture-only".into()),
            authorize: base.join(&format!("/{provider}/authorize")).unwrap(),
            token: base.join(&format!("/{provider}/token")).unwrap(),
        };
        Self {
            http,
            google: client("google"),
            github: client("github"),
            google_keys: base.join("/google/keys").unwrap(),
            github_user: base.join("/github/user").unwrap(),
        }
    }
}
