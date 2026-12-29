//! Connect an online identity to the exact existing local passkey session.

use axum::http::HeaderMap;
use chrono::Utc;
use prism3d_host_db::Transaction;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use super::outcomes::Intent;
use super::{
    ApprovalError, ApprovalPurpose, ApprovalRequest, BrowserProof, HostedApprovals, OutboundPoll,
    PendingApproval, RequestId, ResultId, RetrievedApproval, TabProof, configured, links,
    server_time,
};
use crate::Host;
use crate::browser_sessions::Mode;
use crate::cookie::{Session, Way};
use crate::sign_in::{permissions, session};

/// One browser-and-tab operation for an existing profile. Never restore an
/// unfinished link after a Workshop restart.
#[must_use]
pub struct LinkApproval {
    owner: Session,
    pending: PendingApproval,
}

impl LinkApproval {
    /// Record an intent for the initiating browser's current, recently proven
    /// local passkey session. No profile identifier is accepted from the tab.
    ///
    /// # Errors
    /// Refuses unavailable hosted configuration, signed-out, shared, or
    /// non-fresh sessions, and storage failure.
    pub async fn start(
        host: &Host,
        headers: &HeaderMap,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<Self, LinkError> {
        let client = configured(host).ok_or(LinkError::NotConfigured)?;
        let mut tx = host.pool.begin_fence().await?;
        let owner = presented_passkey(host, headers, &mut tx).await?;
        hold_owner(&mut tx, &owner).await?;
        let now = Utc::now();
        let deadline = owner
            .direct_proof_deadline(now)
            .ok_or(LinkError::LocalProof)?;
        let operation = Self {
            owner,
            pending: client.start(
                ApprovalPurpose::Link,
                browser,
                tab,
                server_time(now),
                Some(server_time(deadline)),
            )?,
        };
        let intent = operation.intent(client);
        intent.save(&mut tx, now, intent.expiry()?).await?;
        tx.commit().await?;
        Ok(operation)
    }

    /// Public operation description for the authenticated broker exchange.
    #[must_use]
    pub fn request(&self) -> &ApprovalRequest {
        self.pending.request()
    }

    pub(crate) fn check_browser(
        &self,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), ApprovalError> {
        self.pending.check_browser(browser, tab)
    }

    /// Prepare a poll only for the original browser and tab.
    ///
    /// # Errors
    /// Refuses mismatched browser proofs, configuration, or an ended request.
    pub fn poll(
        &self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<OutboundPoll, LinkError> {
        self.check_browser(browser, tab)?;
        Ok(self
            .client(host)?
            .poll(&self.pending, server_time(Utc::now()))?)
    }

    /// Atomically attach the exact approved subject to the original local
    /// profile. Do not issue a new session, change access, or reveal the
    /// profile holding a conflicting link.
    ///
    /// # Errors
    /// Refuses signed-out, changed, or expired local proof, invalid/expired
    /// broker approval, conflicting links, and storage failures.
    pub async fn complete(
        &mut self,
        host: &Host,
        headers: &HeaderMap,
        reply: &RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<Linked, LinkError> {
        let client = self.client(host)?;
        let approval =
            client.verify(&self.pending, reply, browser, tab, server_time(Utc::now()))?;
        let mut tx = host.pool.begin_fence().await?;
        let caller = presented_passkey(host, headers, &mut tx).await?;
        if caller.id != self.owner.id
            || caller.version != self.owner.version
            || caller.profile_id != self.owner.profile_id
        {
            return Err(LinkError::LocalProof);
        }
        hold_owner(&mut tx, &caller).await?;
        let link = links::insert(
            &mut tx,
            caller.profile_id,
            &approval,
            self.request().started_at(),
        )
        .await?
        .ok_or(LinkError::Conflict)?;
        let result = approval.result_id();
        self.transition(client, &mut tx, Some(result)).await?;
        let now = Utc::now();
        if caller.direct_proof_deadline(now).is_none() || server_time(now) >= approval.expires_at()
        {
            return Err(ApprovalError::Expired.into());
        }
        tx.commit().await?;
        self.pending.end();
        Ok(Linked {
            link,
            request: self.request().id(),
            result,
        })
    }

    /// Cancel locally even if the broker is unreachable. The initiating tab
    /// may cancel after sign-out; cancellation cannot grant access.
    ///
    /// # Errors
    /// Refuses wrong browser/tab proof, stale intent or storage failure.
    pub async fn cancel(
        &mut self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), LinkError> {
        let client = self.client(host)?;
        self.pending.check_browser(browser, tab)?;
        let mut tx = host.pool.begin_fence().await?;
        self.transition(client, &mut tx, None).await?;
        tx.commit().await?;
        self.pending.end();
        Ok(())
    }

    fn client<'a>(&self, host: &'a Host) -> Result<&'a HostedApprovals, LinkError> {
        let client = configured(host).ok_or(LinkError::NotConfigured)?;
        if crate::browser_sessions::installation_id(&host.session_key) != self.owner.installation_id
        {
            return Err(ApprovalError::RequestMismatch.into());
        }
        client.check_workshop(self.request())?;
        Ok(client)
    }

    fn intent(&self, client: &HostedApprovals) -> Intent<'_> {
        let binding = Sha256::new()
            .chain_update(b"prism3d:hosted-account-link:v1")
            .chain_update(self.owner.profile_id.as_bytes())
            .chain_update(self.owner.id.as_bytes())
            .chain_update(self.owner.version.to_be_bytes())
            .finalize()
            .into();
        Intent::new(
            self.owner.installation_id,
            &self.pending,
            Mode::Personal,
            client,
        )
        .bind(binding)
    }

    async fn transition(
        &self,
        client: &HostedApprovals,
        tx: &mut Transaction<'_>,
        result: Option<ResultId>,
    ) -> Result<(), LinkError> {
        let now = Utc::now();
        self.pending.waiting_at(server_time(now))?;
        if !self.intent(client).transition(tx, result, now).await? {
            return Err(ApprovalError::Ended.into());
        }
        Ok(())
    }
}

pub(super) async fn presented_passkey(
    host: &Host,
    headers: &HeaderMap,
    tx: &mut Transaction<'_>,
) -> Result<Session, LinkError> {
    let caller = session::presented(host, headers, tx.into())
        .await?
        .ok_or(LinkError::LocalProof)?;
    if !matches!(caller.session.way, Way::Passkey(_)) {
        return Err(LinkError::LocalProof);
    }
    Ok(caller.session)
}

pub(super) async fn hold_owner(
    tx: &mut Transaction<'_>,
    caller: &Session,
) -> Result<(), LinkError> {
    if !permissions::hold(tx, caller, permissions::Action::Personal(caller.profile_id)).await?
        || !caller.recent()
    {
        return Err(LinkError::LocalProof);
    }
    Ok(())
}

/// Local link and the result to acknowledge. No session or browser bearer.
#[must_use]
pub struct Linked {
    pub link: Uuid,
    pub request: RequestId,
    pub result: ResultId,
}

#[derive(Debug, Error)]
pub enum LinkError {
    #[error("hosted sign-in is not configured for this Workshop")]
    NotConfigured,
    #[error("prove control of this profile with a fresh local passkey on a remembered browser")]
    LocalProof,
    #[error("the verified identity cannot be linked")]
    Conflict,
    #[error(transparent)]
    Approval(#[from] ApprovalError),
    #[error("could not save the local hosted link")]
    Database(#[from] sqlx::Error),
}

#[cfg(test)]
pub(super) mod tests;
