//! A one-use local assertion authorizes one link, never the browser session.

use axum::http::HeaderMap;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fmt;
use subtle::ConstantTimeEq;
use webauthn_rs::prelude::{DiscoverableAuthentication, PublicKeyCredential};

use super::{BrowserProof, LinkApproval, LinkError, TabProof, configured, hold_browser, links};
use crate::Host;
use crate::cookie::{DIRECT_PROOF_LIFETIME, Session, open_brief_with_expiry, seal_brief};
use crate::hosted_approval::{HostedProvider, server_time};
use crate::sign_in::{self, session};

#[derive(Serialize, Deserialize, PartialEq)]
struct LinkOwner {
    session: uuid::Uuid,
    profile: uuid::Uuid,
    version: i64,
    way: crate::cookie::Way,
}

fn owner(headers: &HeaderMap, caller: &Session) -> Result<LinkOwner, LinkError> {
    if !caller.personal() || !crate::matches_profile(headers, caller.profile_id) {
        return Err(LinkError::LocalProof);
    }
    Ok(LinkOwner {
        session: caller.id,
        profile: caller.profile_id,
        version: caller.version,
        way: caller.way,
    })
}

// A different sealed shape from sign-in: neither endpoint can open the
// other's ceremony, even with the same relying party and deployment key.
#[derive(Serialize, Deserialize)]
struct Ceremony {
    link: LinkOwner,
    provider: HostedProvider,
    tab: [u8; 32],
    allowed: Vec<String>,
    authentication: DiscoverableAuthentication,
}

pub(crate) async fn options(
    host: &Host,
    headers: &HeaderMap,
    provider: HostedProvider,
    tab: &TabProof,
) -> Result<Value, LinkError> {
    let caller = session::checked_session(host, headers)
        .await?
        .ok_or(LinkError::LocalProof)?;
    let link = owner(headers, &caller)?;
    let keys = sign_in::credential_ids(&host.pool, link.profile).await?;
    if keys.is_empty() {
        return Err(LinkError::LocalProof);
    }
    // Keep only the challenge and allowed IDs, not a snapshot of keys and
    // counters. The verifier will use the current locked credential.
    let party = sign_in::relying_party(host).ok_or(LinkError::LocalProof)?;
    let Ok((request, authentication)) = party.start_discoverable_authentication() else {
        return Err(LinkError::LocalProof);
    };
    let ceremony = Ceremony {
        link,
        provider,
        tab: tab.digest(),
        allowed: keys.iter().map(|key| URL_SAFE_NO_PAD.encode(key)).collect(),
        authentication,
    };
    let mut public_key = json!(request.public_key);
    public_key["allowCredentials"] = ceremony
        .allowed
        .iter()
        .map(|id| json!({"type": "public-key", "id": id}))
        .collect();
    Ok(json!({"publicKey":public_key,"ceremony":seal_brief(&host.session_key, ceremony)}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Assertion {
    ceremony: String,
    credential: Value,
}

impl fmt::Debug for Assertion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Assertion").finish_non_exhaustive()
    }
}

impl Assertion {
    pub(crate) async fn start(
        self,
        host: &Host,
        headers: &HeaderMap,
        provider: HostedProvider,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<LinkApproval, LinkError> {
        let client = configured(host).ok_or(LinkError::NotConfigured)?;
        let (ceremony, expiry) =
            open_brief_with_expiry::<Ceremony>(&host.session_key, &self.ceremony)
                .ok_or(LinkError::LocalProof)?;
        // Commit the one-use receipt independently, including on a refused
        // assertion. Never nest a pool operation under the SQLite writer.
        if !sign_in::consume_login_state(&host.pool, &self.ceremony).await? {
            return Err(LinkError::LocalProof);
        }
        let credential = ceremony.check(self.credential, provider, tab)?;
        let mut tx = host.pool.begin_fence().await?;
        let caller = session::presented(host, headers, (&mut tx).into())
            .await?
            .ok_or(LinkError::LocalProof)?;
        if ceremony.link != owner(headers, &caller.session)? {
            return Err(LinkError::LocalProof);
        }
        let profile = caller.session.profile_id;
        links::lock_profile(&mut tx, profile).await?;
        let (id, key) =
            sign_in::hold_assertion_key(&mut tx, profile, credential.get_credential_id())
                .await?
                .ok_or(LinkError::LocalProof)?;
        hold_browser(&mut tx, &caller).await?;
        let party = sign_in::relying_party(host).ok_or(LinkError::LocalProof)?;
        let Ok(result) = party.finish_discoverable_authentication_v2(
            &credential,
            ceremony.authentication,
            &key.0,
        ) else {
            return Err(LinkError::LocalProof);
        };
        let now = Utc::now();
        if server_time(now).unix_seconds() >= expiry {
            return Err(LinkError::LocalProof);
        }
        sign_in::record_use(&mut tx, id, key.0, &result).await?;
        let deadline = (now + DIRECT_PROOF_LIFETIME).min(caller.session.window.deadline());
        LinkApproval::record(tx, client, (browser, tab), caller.session, id, deadline).await
    }
}

impl Ceremony {
    fn check(
        &self,
        credential: Value,
        provider: HostedProvider,
        tab: &TabProof,
    ) -> Result<PublicKeyCredential, LinkError> {
        if self.provider != provider || !bool::from(self.tab.ct_eq(&tab.digest())) {
            return Err(LinkError::LocalProof);
        }
        let Ok(key) = serde_json::from_value::<PublicKeyCredential>(credential) else {
            return Err(LinkError::LocalProof);
        };
        if key.type_ != "public-key"
            || key.id != URL_SAFE_NO_PAD.encode(key.get_credential_id())
            || !self.allowed.contains(&key.id)
            || key
                .get_user_unique_id()
                .is_some_and(|id| id != self.link.profile.as_bytes())
        {
            return Err(LinkError::LocalProof);
        }
        Ok(key)
    }
}
