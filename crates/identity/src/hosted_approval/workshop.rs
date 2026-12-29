//! Complete hosted sign-in as an already-linked Workshop member. The broker
//! never controls access, grants, or the browser session.

mod store;

use axum::http::HeaderMap;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use super::{
    ApprovalError, ApprovalPurpose, ApprovalRequest, BrowserProof, HostedApprovals, OutboundPoll,
    PendingApproval, RequestId, ResultId, RetrievedApproval, ServerTime, TabProof,
};
use crate::Host;
use crate::browser_sessions::{IssueError, Mode, Proof, installation_id};
use crate::cookie::Way;
use crate::cookie_headers::set_session;
use crate::sign_in::session;

/// The initiating process holds this operation. It is not clonable or
/// serializable: a Workshop restart does not resume unfinished sign-ins.
#[must_use]
pub struct ReturningApproval {
    scope: Uuid,
    mode: Mode,
    pending: PendingApproval,
}

impl ReturningApproval {
    /// Start an operation for an already-linked member, never setup or join.
    /// A remembered browser must be an explicit choice by the initiating tab.
    ///
    /// # Errors
    /// Refuses unconfigured or mismatched Workshop registration, or returns
    /// a storage failure instead of starting an unrecorded operation.
    pub async fn start(
        host: &Host,
        mode: Mode,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<Self, CompletionError> {
        Self::start_at(host, mode, browser, tab, Utc::now()).await
    }

    async fn start_at(
        host: &Host,
        mode: Mode,
        browser: &BrowserProof,
        tab: &TabProof,
        now: DateTime<Utc>,
    ) -> Result<Self, CompletionError> {
        let client = configured(host)?;
        let approval = Self {
            scope: installation_id(&host.session_key),
            mode,
            pending: client.start(
                ApprovalPurpose::SignIn,
                browser,
                tab,
                server_time(now),
                None,
            )?,
        };
        let mut tx = host.pool.begin().await?;
        approval.intent(client).save(&mut tx, now).await?;
        tx.commit().await?;
        Ok(approval)
    }

    /// The outbound request; contains no browser proof or local account data.
    #[must_use]
    pub fn request(&self) -> &ApprovalRequest {
        self.pending.request()
    }

    /// Prepare the next signed poll after verifying that this operation still
    /// belongs to the current Workshop. Do not hold a database transaction
    /// across the broker request.
    ///
    /// # Errors
    /// Refuses ended or mismatched operations and invalid installation keys.
    pub fn poll(&self, host: &Host) -> Result<OutboundPoll, CompletionError> {
        Ok(self
            .client(host)?
            .poll(&self.pending, server_time(Utc::now()))?)
    }

    /// Verify the result and commit one live browser session with its outcome.
    /// The caller may send the cookie and then acknowledge the result only
    /// after this returns. A lost reply requires a new sign-in, not a new cookie.
    ///
    /// # Errors
    /// Refuses invalid proof, stale/cancelled/replayed requests, unknown links,
    /// suspended profiles and storage failures without issuing a usable cookie.
    pub async fn complete(
        &mut self,
        host: &Host,
        result: &RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
        headers: &HeaderMap,
    ) -> Result<CompletedSignIn, CompletionError> {
        let client = self.client(host)?;
        let approval =
            client.verify(&self.pending, result, browser, tab, server_time(Utc::now()))?;
        let mut tx = host.pool.begin().await?;
        let grant = store::lock_linked(&mut tx, &approval)
            .await?
            .ok_or(CompletionError::Denied)?;
        if session::presented(host, headers, (&mut tx).into())
            .await?
            .is_some_and(|previous| previous.session.profile_id != grant.profile)
        {
            return Err(CompletionError::Denied);
        }
        let now = Utc::now();
        self.ensure_live(approval.expires_at(), now)?;
        let result = approval.result_id();
        let issued =
            session::issue_browser(headers, &mut tx, self.proof(grant), self.mode, now).await?;
        self.intent(client)
            .transition(&mut tx, Some(result), now)
            .await?;
        self.ensure_live(approval.expires_at(), Utc::now())?;
        tx.commit().await?;
        self.pending.end();
        Ok(CompletedSignIn {
            request: self.request().id(),
            result,
            set_cookie: set_session(&issued, &host.public_url),
        })
    }

    /// End the local operation without waiting on a broker call. A later
    /// broker cancellation is best-effort and does not restore local access.
    ///
    /// # Errors
    /// Refuses wrong browser/tab proof, expired operations, and a request
    /// whose completion/cancellation has already committed.
    pub async fn cancel(
        &mut self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), CompletionError> {
        let client = self.client(host)?;
        self.pending.check_browser(browser, tab)?;
        let mut tx = host.pool.begin().await?;
        let now = Utc::now();
        self.pending.waiting_at(server_time(now))?;
        self.intent(client).transition(&mut tx, None, now).await?;
        tx.commit().await?;
        self.pending.end();
        Ok(())
    }

    fn client<'a>(&self, host: &'a Host) -> Result<&'a HostedApprovals, CompletionError> {
        if installation_id(&host.session_key) != self.scope {
            return Err(ApprovalError::RequestMismatch.into());
        }
        let client = configured(host)?;
        client.check_workshop(self.request())?;
        Ok(client)
    }

    fn ensure_live(
        &self,
        result_deadline: ServerTime,
        now: DateTime<Utc>,
    ) -> Result<(), ApprovalError> {
        let now = server_time(now);
        self.pending.waiting_at(now)?;
        if now >= result_deadline {
            return Err(ApprovalError::Expired);
        }
        Ok(())
    }

    fn proof(&self, grant: store::LinkedGrant) -> Proof {
        Proof {
            installation_id: self.scope,
            profile_id: grant.profile,
            access_version: grant.version,
            way: Way::Hosted {
                registration: self.request().installation().uuid(),
                link: grant.link,
            },
            // An approval is not direct Workshop proof, even with auth_time.
            direct_proof_at: None,
        }
    }

    fn intent(&self, client: &HostedApprovals) -> store::Intent<'_> {
        let mode = match self.mode {
            Mode::Personal => b'p',
            Mode::Shared => b's',
        };
        // Origin and issuer are canonical URL strings without newlines.
        let digest = Sha256::new()
            .chain_update(self.pending.binding_digest())
            .chain_update([mode])
            .chain_update(client.origin.as_str())
            .chain_update(b"\n")
            .chain_update(client.broker.issuer())
            .finalize()
            .into();
        store::Intent {
            scope: self.scope,
            request: self.request(),
            digest,
        }
    }
}

fn configured(host: &Host) -> Result<&HostedApprovals, CompletionError> {
    host.hosted_approvals
        .as_deref()
        .filter(|client| client.origin.as_str() == host.public_url)
        .ok_or(CompletionError::NotConfigured)
}

fn server_time(now: DateTime<Utc>) -> ServerTime {
    ServerTime::from_unix_seconds(u64::try_from(now.timestamp()).unwrap_or_default())
}

/// One committed outcome. Do not reuse its cookie on retries or log it.
#[must_use]
pub struct CompletedSignIn {
    request: RequestId,
    result: ResultId,
    set_cookie: String,
}

impl CompletedSignIn {
    /// The committed request and result to acknowledge over authenticated transport.
    #[must_use]
    pub fn acknowledgement(&self) -> (RequestId, ResultId) {
        (self.request, self.result)
    }

    /// Deliver the session only to the initiating browser as `Set-Cookie`.
    #[must_use]
    pub fn into_set_cookie(self) -> String {
        self.set_cookie
    }
}

#[derive(Debug, Error)]
pub enum CompletionError {
    #[error("hosted sign-in is not configured for the Workshop origin")]
    NotConfigured,
    #[error("no eligible linked Workshop account")]
    Denied,
    #[error(transparent)]
    Approval(#[from] ApprovalError),
    #[error("could not record the Workshop approval outcome")]
    Database(#[from] sqlx::Error),
    #[error("could not issue the Workshop browser session")]
    Issue(#[from] IssueError),
}

#[cfg(test)]
mod tests;
