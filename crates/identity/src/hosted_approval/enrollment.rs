//! Enroll a new Workshop member using a local signup code, verified hosted
//! identity evidence and a local passkey. Existing profiles are not targets.

use axum::http::HeaderMap;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;
use webauthn_rs::prelude::{PasskeyRegistration, RegisterPublicKeyCredential, WebauthnError};

use super::outcomes::Intent;
use super::workshop::CompletedSignIn;
use super::{
    ApprovalError, ApprovalPurpose, ApprovalRequest, BrowserProof, HostedApprovals, OutboundPoll,
    PendingApproval, RetrievedApproval, TabProof, VerifiedApproval, configured, server_time,
};
use crate::Host;
use crate::browser_sessions::{IssueError, Mode, Proof, installation_id};
use crate::cookie::Way;
use crate::cookie_headers::set_session;
use crate::profiles::{self, SignupCode, SignupKind};
use crate::sign_in::permissions::{self, Action};
use crate::sign_in::{add_passkey, registration_options, relying_party, session};

/// Which local signup authority this ceremony needs. Recovery is separate.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EnrollmentPurpose {
    /// Create the first Admin using the installation's setup code.
    Setup,
    /// Join as a new User using an active Admin's invitation.
    Join,
}

impl EnrollmentPurpose {
    fn kinds(self) -> (SignupKind, ApprovalPurpose) {
        match self {
            Self::Setup => (SignupKind::Setup, ApprovalPurpose::Setup),
            Self::Join => (SignupKind::Invite, ApprovalPurpose::Join),
        }
    }
}

/// Local signup input; none of these fields go to the broker.
pub struct Signup<'a> {
    pub purpose: EnrollmentPurpose,
    pub code: &'a str,
    pub name: &'a str,
}

/// One in-memory signup. A Workshop restart discards it; it cannot be
/// serialized or resumed from an approval alone.
#[must_use]
pub struct Enrollment {
    scope: Uuid,
    mode: Mode,
    code: SignupCode,
    profile: Uuid,
    name: String,
    issuer: String,
    pending: PendingApproval,
    candidate: Option<Candidate>,
}

struct Candidate {
    approval: VerifiedApproval,
    registration: PasskeyRegistration,
    options: Value,
}

impl Enrollment {
    /// Validate a local code before starting the outbound hosted request.
    /// The code remains unused until the verified passkey is saved.
    ///
    /// # Errors
    /// Refuses an unsupported origin, invalid name, unusable or wrong kind
    /// of code, or an intent that cannot be persisted.
    pub async fn start(
        host: &Host,
        signup: Signup<'_>,
        mode: Mode,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<Self, EnrollmentError> {
        let client = configured(host).ok_or(EnrollmentError::NotConfigured)?;
        if relying_party(host).is_none() {
            return Err(EnrollmentError::PasskeyUnavailable);
        }
        let (kind, purpose) = signup.purpose.kinds();
        let name = profiles::profile_name(signup.name).ok_or(EnrollmentError::InvalidName)?;
        let code = profiles::signup_code(&host.pool, signup.code, kind)
            .await?
            .ok_or(EnrollmentError::CodeGone)?;
        let now = Utc::now();
        let pending = client.start(
            purpose,
            browser,
            tab,
            server_time(now),
            code.expires_at().map(server_time),
        )?;
        let operation = Self {
            scope: installation_id(&host.session_key),
            mode,
            code,
            profile: Uuid::new_v4(),
            name,
            issuer: client.broker.issuer().to_owned(),
            pending,
            candidate: None,
        };
        let mut tx = host.pool.begin_fence().await?;
        let intent = operation.intent(client);
        intent.save(&mut tx, now, intent.expiry()?).await?;
        operation.pending.waiting_at(server_time(Utc::now()))?;
        tx.commit().await?;
        Ok(operation)
    }

    /// The exact outbound request; never send local signup data to the broker.
    #[must_use]
    pub fn request(&self) -> &ApprovalRequest {
        self.pending.request()
    }

    /// Check both initiating proofs before driving the operation from a request.
    ///
    /// # Errors
    /// Refuses a different browser or tab.
    pub fn check_browser(
        &self,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), ApprovalError> {
        self.pending.check_browser(browser, tab)
    }

    /// Prepare the next signed poll; keep broker I/O outside any transaction.
    ///
    /// # Errors
    /// Refuses ended, expired or mismatched operations or invalid signing keys.
    pub fn poll(&self, host: &Host) -> Result<OutboundPoll, EnrollmentError> {
        Ok(self
            .client(host)?
            .poll(&self.pending, server_time(Utc::now()))?)
    }

    /// Stage verified hosted evidence, and issue the local WebAuthn creation
    /// options to the initiating tab. A retry of the same result does not
    /// replace its challenge. This step does not grant membership or a session.
    ///
    /// # Errors
    /// Refuses invalid proof, a stale or different result, or a failed local
    /// WebAuthn challenge.
    pub fn accept_approval(
        &mut self,
        host: &Host,
        result: &RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<Value, EnrollmentError> {
        let approval = self.client(host)?.verify(
            &self.pending,
            result,
            browser,
            tab,
            server_time(Utc::now()),
        )?;
        if let Some(candidate) = &self.candidate {
            if candidate.approval.result_id() != approval.result_id() {
                return Err(ApprovalError::RequestMismatch.into());
            }
            return Ok(candidate.options.clone());
        }
        let party = relying_party(host).ok_or(EnrollmentError::PasskeyUnavailable)?;
        let (options, registration) = registration_options(&party, self.profile, &self.name, None)
            .map_err(EnrollmentError::PasskeyOptions)?;
        self.candidate = Some(Candidate {
            approval,
            registration,
            options: options.clone(),
        });
        Ok(options)
    }

    /// Verify the new local passkey and commit profile, passkey, new hosted
    /// link, browser session, code consumption and approval outcome together.
    /// Deliver the cookie and acknowledge the approval only after this returns.
    ///
    /// # Errors
    /// Refuses missing or stale evidence, wrong browser/tab, failed passkey
    /// verification, an unusable code, existing links or sessions, and storage
    /// failures without creating a usable session.
    pub async fn complete(
        &mut self,
        host: &Host,
        credential: &RegisterPublicKeyCredential,
        browser: &BrowserProof,
        tab: &TabProof,
        headers: &HeaderMap,
    ) -> Result<CompletedSignIn, EnrollmentError> {
        let client = self.client(host)?;
        self.check_browser(browser, tab)?;
        self.pending.waiting_at(server_time(Utc::now()))?;
        let candidate = self
            .candidate
            .as_ref()
            .ok_or(EnrollmentError::ApprovalRequired)?;
        Self::check_expiry(&candidate.approval, Utc::now())?;
        let party = relying_party(host).ok_or(EnrollmentError::PasskeyUnavailable)?;
        let passkey = party
            .finish_passkey_registration(credential, &candidate.registration)
            .map_err(EnrollmentError::PasskeyRejected)?;
        let mut tx = host.pool.begin_fence().await?;
        if permissions::recheck(host, headers, &mut tx, Action::ViewWorkshop).await? {
            return Err(EnrollmentError::AlreadySignedIn);
        }
        if !self.code.join(&mut tx, self.profile, &self.name).await? {
            return Err(EnrollmentError::CodeGone);
        }
        let approval = &candidate.approval;
        let result = approval.result_id();
        let link =
            super::links::insert(&mut tx, self.profile, approval, self.request().started_at())
                .await?
                .ok_or(EnrollmentError::AlreadyLinked)?;
        add_passkey(&mut tx, self.profile, &passkey, "Passkey").await?;
        let now = Utc::now();
        Self::check_expiry(approval, now)?;
        let issued =
            session::issue_browser(headers, &mut tx, self.session_proof(link), self.mode, now)
                .await?;
        if !self
            .intent(client)
            .transition(&mut tx, Some(result), Utc::now())
            .await?
        {
            return Err(ApprovalError::Ended.into());
        }
        Self::check_expiry(approval, Utc::now())?;
        tx.commit().await?;
        self.end();
        Ok(CompletedSignIn {
            request: self.request().id(),
            result,
            set_cookie: set_session(&issued, &host.public_url),
        })
    }

    /// Cancel the exact local operation without using the signup code.
    ///
    /// # Errors
    /// Refuses wrong proofs, stale operations, or a cancellation that does
    /// not commit.
    pub async fn cancel(
        &mut self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> Result<(), EnrollmentError> {
        let client = self.client(host)?;
        self.check_browser(browser, tab)?;
        let mut tx = host.pool.begin_fence().await?;
        let now = Utc::now();
        self.pending.waiting_at(server_time(now))?;
        if !self.intent(client).transition(&mut tx, None, now).await? {
            return Err(ApprovalError::Ended.into());
        }
        tx.commit().await?;
        self.end();
        Ok(())
    }

    fn end(&mut self) {
        self.pending.end();
        self.candidate = None;
    }

    fn client<'a>(&self, host: &'a Host) -> Result<&'a HostedApprovals, EnrollmentError> {
        let client = configured(host).ok_or(EnrollmentError::NotConfigured)?;
        client.check_workshop(self.request())?;
        if self.scope != installation_id(&host.session_key) || self.issuer != client.broker.issuer()
        {
            return Err(ApprovalError::RequestMismatch.into());
        }
        Ok(client)
    }

    fn session_proof(&self, link: Uuid) -> Proof {
        Proof {
            installation_id: self.scope,
            profile_id: self.profile,
            access_version: 0,
            way: Way::Hosted {
                registration: self.request().installation().uuid(),
                link,
            },
            // Hosted identity evidence is not direct reauthentication.
            direct_proof_at: None,
        }
    }

    fn check_expiry(approval: &VerifiedApproval, now: DateTime<Utc>) -> Result<(), ApprovalError> {
        if server_time(now) >= approval.expires_at() {
            return Err(ApprovalError::Expired);
        }
        Ok(())
    }

    fn intent(&self, client: &HostedApprovals) -> Intent<'_> {
        let binding = Sha256::new()
            .chain_update(b"prism3d:hosted-workshop-signup:v1")
            .chain_update(self.code.id().as_bytes())
            .chain_update(self.code.kind().as_str())
            .chain_update(self.profile.as_bytes())
            .chain_update(self.name.as_bytes())
            .finalize()
            .into();
        Intent::new(self.scope, &self.pending, self.mode, client).bind(binding)
    }
}

/// Why a hosted signup step was refused.
#[derive(Debug, Error)]
pub enum EnrollmentError {
    #[error("hosted enrollment is not configured for the Workshop origin")]
    NotConfigured,
    #[error("invalid profile name")]
    InvalidName,
    #[error("setup code or invitation is not usable")]
    CodeGone,
    #[error("sign out before creating another profile")]
    AlreadySignedIn,
    #[error("this hosted identity is already linked in the Workshop")]
    AlreadyLinked,
    #[error("hosted approval is still required")]
    ApprovalRequired,
    #[error("local passkeys are unavailable at this Workshop origin")]
    PasskeyUnavailable,
    #[error("could not start local passkey registration")]
    PasskeyOptions(#[source] WebauthnError),
    #[error("local passkey registration was not verified")]
    PasskeyRejected(#[source] WebauthnError),
    #[error(transparent)]
    Approval(#[from] ApprovalError),
    #[error("could not record Workshop enrollment")]
    Database(#[from] sqlx::Error),
    #[error("could not issue the Workshop browser session")]
    Issue(#[from] IssueError),
}

#[cfg(test)]
pub(super) mod tests;
