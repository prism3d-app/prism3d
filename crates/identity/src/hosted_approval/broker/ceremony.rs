//! Durable browser ceremony, with no provider token or Workshop browser proof in storage.

pub(super) mod store;

use std::num::NonZeroU64;

use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::types::Json;
use uuid::Uuid;

use super::store::{State, db_time};
use super::{
    ApprovalPurpose, ApprovalSigner, AssertionUse, Binding, BrokerStore, BrokerStoreError,
    ConfirmedIdentity, PairwiseSubject, RegisteredWorkshop, RegistrationRequest, ServerTime,
    StoredRequestId, WorkshopOrigin, confirmed_result, store::claim,
};
use crate::cookie::code_challenge;
use crate::hosted_approval::InstallationId;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Provider {
    Google,
    Github,
}

impl Provider {
    pub(super) fn path(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
        }
    }

    pub(super) fn issuer(self) -> &'static str {
        match self {
            Self::Google => "https://accounts.google.com",
            Self::Github => "https://github.com",
        }
    }
}

pub(super) enum ProviderIdentity {
    Google {
        subject: String,
        authenticated_at: Option<ServerTime>,
    },
    Github(NonZeroU64),
}

impl ProviderIdentity {
    fn parts(self) -> (Provider, String, Option<ServerTime>) {
        match self {
            Self::Google {
                subject,
                authenticated_at,
            } => (Provider::Google, subject, authenticated_at),
            Self::Github(id) => (Provider::Github, id.to_string(), None),
        }
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Link {
    pub handle: Uuid,
    pub comparison_code: String,
}

#[derive(sqlx::FromRow)]
pub(super) struct Context {
    #[sqlx(rename = "request_id")]
    key: StoredRequestId,
    installation: Uuid,
    origin: String,
    binding: Json<Binding>,
    pub comparison_code: String,
}

impl Context {
    pub(super) fn installation(&self) -> InstallationId {
        InstallationId::from_uuid(self.installation)
    }

    pub(super) fn origin(&self) -> Result<WorkshopOrigin, BrokerStoreError> {
        WorkshopOrigin::parse(&self.origin).map_err(BrokerStoreError::StoredOrigin)
    }

    pub(super) fn purpose(&self) -> ApprovalPurpose {
        self.binding.0.purpose
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Challenge {
    pub verifier: String,
    pub nonce: String,
}

impl Challenge {
    pub(super) fn s256(&self) -> String {
        code_challenge(&self.verifier)
    }
}

pub(super) struct Start {
    pub id: Uuid,
    pub proof: Uuid,
    pub challenge: Challenge,
}

#[derive(Clone, Copy)]
pub(super) struct BrowserAttempt {
    pub id: Uuid,
    pub proof: Uuid,
}

impl BrowserAttempt {
    fn digest(self) -> Vec<u8> {
        Sha256::digest(self.proof.as_bytes()).to_vec()
    }
}

impl BrokerStore {
    pub(super) async fn register_link(
        &self,
        workshop: &RegisteredWorkshop,
        request: RegistrationRequest<'_>,
        assertion: Option<AssertionUse>,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<Link, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = clock();
        if let Some(receipt) = assertion {
            claim(&mut tx, workshop, receipt, now).await?;
        }
        let registered = if assertion.is_some_and(|receipt| receipt.expires_at > request.expires_at)
        {
            Err(BrokerStoreError::Unavailable)
        } else {
            super::store::register(&mut tx, workshop, &request, now).await
        };
        let key = match registered {
            Ok(key) => key,
            Err(BrokerStoreError::Unavailable) => {
                // As with poll, a normally refused attempt still consumes its signed receipt.
                tx.commit().await?;
                return Err(BrokerStoreError::Unavailable);
            }
            Err(error) => return Err(error),
        };
        let link = store::ensure_link(&mut tx, key).await?;
        tx.commit().await?;
        Ok(link)
    }

    pub(super) async fn hosted_context(
        &self,
        handle: Uuid,
        now: ServerTime,
    ) -> Result<Context, BrokerStoreError> {
        store::context(&self.pool, handle, now).await
    }

    pub(super) async fn begin_ceremony(
        &self,
        handle: Uuid,
        provider: Provider,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<Start, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let context = store::context(&mut *tx, handle, clock()).await?;
        let start = Start {
            id: Uuid::new_v4(),
            proof: Uuid::new_v4(),
            challenge: Challenge {
                verifier: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
                nonce: Uuid::new_v4().simple().to_string(),
            },
        };
        store::begin(&mut tx, context.key, provider, &start).await?;
        tx.commit().await?;
        Ok(start)
    }

    pub(super) async fn claim_callback(
        &self,
        attempt: BrowserAttempt,
        provider: Provider,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<Challenge, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let challenge = store::claim_callback(&mut tx, attempt, provider, clock()).await?;
        tx.commit().await?;
        Ok(challenge)
    }

    pub(super) async fn record_provider(
        &self,
        attempt: BrowserAttempt,
        identity: ProviderIdentity,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<Uuid, BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let (provider, subject, auth_time) = identity.parts();
        let handle = store::record_provider(
            &mut tx,
            attempt,
            (provider, subject, auth_time.map(db_time).transpose()?),
            clock(),
        )
        .await?;
        tx.commit().await?;
        Ok(handle)
    }

    pub(super) async fn reviewed_context(
        &self,
        handle: Uuid,
        attempt: BrowserAttempt,
        now: ServerTime,
    ) -> Result<(Context, Provider), BrokerStoreError> {
        let context = self.hosted_context(handle, now).await?;
        let candidate = store::candidate(&self.pool, context.key, attempt).await?;
        Ok((context, candidate.provider()?))
    }

    pub(super) async fn confirm_browser(
        &self,
        handle: Uuid,
        attempt: BrowserAttempt,
        comparison_code: &str,
        signer: &ApprovalSigner,
        clock: impl FnOnce() -> ServerTime,
    ) -> Result<(), BrokerStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = clock();
        let context = store::context(&mut *tx, handle, now).await?;
        if comparison_code != context.comparison_code {
            return Err(BrokerStoreError::Unavailable);
        }
        let workshop = RegisteredWorkshop::verified(
            InstallationId::from_uuid(context.installation),
            context.origin()?,
        );
        let candidate = store::candidate(&mut *tx, context.key, attempt).await?;
        let row = super::store::find(&mut tx, &workshop, context.key, now)
            .await?
            .filter(|row| row.state == State::Pending)
            .ok_or(BrokerStoreError::Unavailable)?;
        let subject = store::map_subject(&mut tx, workshop.installation, &candidate).await?;
        let identity = ConfirmedIdentity::verified(
            &workshop,
            context.binding.0.request_id,
            PairwiseSubject::from_uuid(subject),
            candidate.authenticated_at()?,
        );
        let (result, assertion) = confirmed_result(&identity, signer, &row, now)?;
        super::store::confirm(&mut tx, context.key, result, assertion).await?;
        tx.commit().await?;
        Ok(())
    }
}
