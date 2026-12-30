//! The passkey signs a fresh challenge belonging to one Host review. A
//! successful assertion does not refresh or replace the approving session.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait};
use serde_json::{Value, json};
use uuid::Uuid;
use webauthn_rs::prelude::{DiscoverableAuthentication, PublicKeyCredential};

use super::{Error, Host, Pairing, Review, permissions, profiles, session, store};
use crate::sign_in::{passkey_store, relying_party};

pub(super) struct Challenge {
    pub options: Value,
    authentication: DiscoverableAuthentication,
    allowed: Vec<String>,
}

pub(super) async fn challenge(
    host: &Host,
    tx: &mut Transaction<'_>,
    profile: Uuid,
) -> sqlx::Result<Option<Challenge>> {
    let Some(party) = relying_party(host) else {
        return Ok(None);
    };
    let keys = passkey_store::read_credential_ids(tx.into(), profile).await?;
    if keys.is_empty() {
        return Ok(None);
    }
    let Ok((request, authentication)) = party.start_discoverable_authentication() else {
        return Ok(None);
    };
    let allowed: Vec<_> = keys.iter().map(|key| URL_SAFE_NO_PAD.encode(key)).collect();
    let mut options = json!(request);
    options["publicKey"]["allowCredentials"] = allowed
        .iter()
        .map(|id| json!({"type":"public-key", "id":id}))
        .collect();
    Ok(Some(Challenge {
        options,
        authentication,
        allowed,
    }))
}

impl Challenge {
    fn accepts(&self, credential: &PublicKeyCredential, profile: Uuid) -> bool {
        credential.type_ == "public-key"
            && self.allowed.contains(&credential.id)
            && credential.id == URL_SAFE_NO_PAD.encode(credential.get_credential_id())
            && credential
                .get_user_unique_id()
                .is_none_or(|id| id == profile.as_bytes())
    }
}

impl Pairing<'_> {
    /// Consume this review's challenge, not the browser's last sign-in proof.
    ///
    /// # Errors
    /// Reject a changed browser, wrong assertion, expired request or lost access.
    pub async fn approve(
        &self,
        mut review: Review,
        credential: PublicKeyCredential,
    ) -> Result<(), Error> {
        let challenge = review.challenge.take().ok_or(Error::FreshProof)?;
        let mut tx = self.begin().await?;
        let caller = session::presented(self.host, self.headers, (&mut tx).into())
            .await?
            .ok_or(Error::Denied)?;
        if caller.session.id != review.approver
            || self.origin != review.origin
            || !crate::matches_profile(self.headers, caller.session.profile_id)
        {
            return Err(Error::Denied);
        }
        let profile = caller.session.profile_id;
        if !challenge.accepts(&credential, profile) {
            return Err(Error::FreshProof);
        }
        // Profile first. Take the assertion key for update before holding
        // the session's sign-in method, which may be the very same key.
        let lock = profiles::locked_roster(tx.engine())
            .and_where(Expr::col("id").eq(profile))
            .take();
        query_tx!(&mut tx, lock, query_with, execute)?;
        let (id, key) =
            passkey_store::hold_assertion_key(&mut tx, profile, credential.get_credential_id())
                .await?
                .ok_or(Error::FreshProof)?;
        if !caller
            .hold(&mut tx, permissions::Action::ViewWorkshop)
            .await?
        {
            return Err(Error::Denied);
        }
        let party = relying_party(self.host).ok_or(Error::FreshProof)?;
        let Ok(result) = party.finish_discoverable_authentication_v2(
            &credential,
            challenge.authentication,
            &key.0,
        ) else {
            return Err(Error::FreshProof);
        };
        passkey_store::record_use(&mut tx, id, key.0, &result).await?;
        store::decide(&mut tx, self, &review, Some(id), &caller.session).await?;
        tx.commit().await?;
        Ok(())
    }
}
