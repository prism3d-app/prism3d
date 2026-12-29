use jsonwebtoken::{
    Algorithm, DecodingKey, Validation,
    jwk::{JwkSet, KeyAlgorithm, PublicKeyUse},
};
use reqwest::Response;
use serde::Deserialize;

use super::{Challenge, ProviderError, Providers, ServerTime, json};
use crate::hosted_approval::broker::ceremony::{Provider, ProviderIdentity};

/// OIDC defines `sub` as at most 255 ASCII characters.
const MAX_SUBJECT_BYTES: usize = 255;
const GOOGLE_ALGORITHM: Algorithm = Algorithm::RS256;

impl Providers {
    pub(super) async fn google_identity(
        &self,
        response: Response,
        challenge: &Challenge,
        clock: &(dyn Fn() -> ServerTime + Sync),
    ) -> Result<ProviderIdentity, ProviderError> {
        let token: Token = json(response).await?;
        let header = jsonwebtoken::decode_header(&token.id_token)?;
        if header.alg != GOOGLE_ALGORITHM || header.crit.is_some() {
            return Err(ProviderError::Rejected);
        }
        let kid = header.kid.as_deref().ok_or(ProviderError::Rejected)?;
        let keys: JwkSet = json(self.http.get(self.google_keys.clone()).send().await?).await?;
        let key = exact_key(&keys, kid)?;
        let client_id = self.google.credentials.client_id.as_str();
        let mut policy = Validation::new(GOOGLE_ALGORITHM);
        policy.set_issuer(&[Provider::Google.issuer()]);
        policy.set_audience(&[client_id]);
        policy.set_required_spec_claims(&["iss", "aud", "sub", "exp"]);
        policy.validate_exp = false; // Use the same injected trusted clock as the approval store.
        let claims = jsonwebtoken::decode::<Claims>(&token.id_token, &key, &policy)?.claims;
        claims.verify(client_id, &challenge.nonce, clock())
    }
}

fn exact_key(keys: &JwkSet, kid: &str) -> Result<DecodingKey, ProviderError> {
    let mut candidates = keys
        .keys
        .iter()
        .filter(|key| key.common.key_id.as_deref() == Some(kid));
    let key = candidates.next().ok_or(ProviderError::Rejected)?;
    if kid.is_empty()
        || candidates.next().is_some()
        || key.common.key_algorithm != Some(KeyAlgorithm::RS256)
        || key.common.public_key_use != Some(PublicKeyUse::Signature)
    {
        return Err(ProviderError::Rejected);
    }
    Ok(DecodingKey::from_jwk(key)?)
}

#[derive(Deserialize)]
struct Token {
    id_token: String,
}

#[derive(Deserialize)]
struct Claims {
    aud: String,
    sub: String,
    azp: Option<String>,
    nonce: String,
    iat: ServerTime,
    exp: ServerTime,
    auth_time: Option<ServerTime>,
}

impl Claims {
    fn verify(
        self,
        client_id: &str,
        nonce: &str,
        now: ServerTime,
    ) -> Result<ProviderIdentity, ProviderError> {
        if !self.matches_ceremony(client_id, nonce) || !self.valid_identity_at(now) {
            return Err(ProviderError::Rejected);
        }
        Ok(ProviderIdentity::Google {
            subject: self.sub,
            authenticated_at: self.auth_time,
        })
    }

    fn matches_ceremony(&self, client_id: &str, nonce: &str) -> bool {
        self.aud == client_id
            && self.azp.as_deref().is_none_or(|party| party == client_id)
            && self.nonce == nonce
    }

    fn valid_identity_at(&self, now: ServerTime) -> bool {
        self.iat <= now
            && now < self.exp
            && self.auth_time.is_none_or(|time| time <= self.iat)
            && !self.sub.is_empty()
            && self.sub.len() <= MAX_SUBJECT_BYTES
            && self.sub.bytes().all(|byte| byte.is_ascii_graphic())
    }
}
