//! Local browser pairing. The comparison code locates a request, never a session.
//! Neither lookup nor approval signs anyone in or registers a passkey.

mod http;
mod limits;
mod proof;
mod redeem;
mod store;

pub(super) use http::{personal_routes, requester_routes};

use axum::http::HeaderMap;
use chrono::{DateTime, Duration, Utc};
use prism3d_host_db::Transaction;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{origin, permissions, session};
use crate::{Host, browser_sessions, cookie::Session, profiles};

const LIFETIME: Duration = Duration::minutes(5);

#[cfg(test)]
tokio::task_local! {
    pub(super) static REQUEST_TIME: std::cell::Cell<DateTime<Utc>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Purpose {
    Session,
    Passkey,
}

impl Purpose {
    fn name(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Passkey => "passkey",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type, Serialize)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum State {
    Pending,
    Approved,
    Denied,
    Cancelled,
    Consumed,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("use the verified workshop address")]
    Address,
    #[error("this browser is already signed in")]
    SignedIn,
    #[error("a personal browser with current access is required")]
    Denied,
    #[error("confirm this request with your passkey")]
    FreshProof,
    #[error("this request is unavailable")]
    Unavailable,
    #[error("too many pairing attempts")]
    Limited,
    #[error("could not check browser pairing")]
    Database(#[from] sqlx::Error),
    #[error("could not issue browser session")]
    Issue(#[from] browser_sessions::IssueError),
}

/// Independent random values from the Host-only cookie and the requesting
/// tab's memory. Neither value is a comparison code or an account credential.
pub struct Requester {
    browser: [u8; 32],
    tab: [u8; 32],
}

impl Requester {
    #[must_use]
    pub fn new(browser: [u8; 32], tab: [u8; 32]) -> Self {
        Self { browser, tab }
    }

    fn binding(&self, id: Uuid, purpose: Purpose) -> Vec<u8> {
        Sha256::new()
            .chain_update(b"prism3d:pairing:request")
            .chain_update(id)
            .chain_update(self.browser)
            .chain_update(self.tab)
            .chain_update(purpose.name())
            .finalize()
            .to_vec()
    }
}

/// Only the initiating tab receives the code. Do not log this value.
pub struct Started {
    pub id: Uuid,
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

/// Keep the reviewed request and session together on the Host. Do not
/// reconstruct this from client-supplied fields on confirmation.
pub struct Review {
    id: Uuid,
    code: String,
    purpose: Purpose,
    origin: String,
    expires_at: DateTime<Utc>,
    approver: Uuid,
    challenge: Option<proof::Challenge>,
}

impl Review {
    /// No passkey available: the reviewer may still deny the request.
    #[must_use]
    pub fn options(&self) -> Option<&serde_json::Value> {
        self.challenge.as_ref().map(|challenge| &challenge.options)
    }

    #[must_use]
    pub fn code(&self) -> &str {
        &self.code
    }

    #[must_use]
    pub fn purpose(&self) -> Purpose {
        self.purpose
    }

    #[must_use]
    pub fn origin(&self) -> &str {
        &self.origin
    }

    #[must_use]
    pub fn expires_at(&self) -> DateTime<Utc> {
        self.expires_at
    }
}

/// Scope every operation to the configured origin, not a forwarded hostname.
pub struct Pairing<'a> {
    host: &'a Host,
    headers: &'a HeaderMap,
    installation: Uuid,
    origin: String,
}

impl<'a> Pairing<'a> {
    /// # Errors
    /// Reject an insecure, ambiguous or cross-origin request.
    pub fn new(host: &'a Host, headers: &'a HeaderMap) -> Result<Self, Error> {
        let url = crate::public_origin(&host.public_url)
            .and_then(|value| url::Url::parse(&value).ok())
            .ok_or(Error::Address)?;
        let origin = url.origin().ascii_serialization();
        if !origin::header_is(headers, axum::http::header::ORIGIN, &origin)
            || (url.scheme() == "http" && url.domain() != Some("localhost"))
        {
            return Err(Error::Address);
        }
        Ok(Self {
            host,
            headers,
            installation: browser_sessions::installation_id(&host.session_key),
            origin,
        })
    }

    async fn begin(&self) -> Result<Transaction<'static>, Error> {
        let mut tx = self.host.pool.begin_fence().await?;
        if !profiles::initialized((&mut tx).into()).await? {
            return Err(Error::Unavailable);
        }
        Ok(tx)
    }

    async fn signed_out(&self) -> Result<Transaction<'static>, Error> {
        let mut tx = self.begin().await?;
        if permissions::recheck(
            self.host,
            self.headers,
            &mut tx,
            permissions::Action::ViewWorkshop,
        )
        .await?
        {
            return Err(Error::SignedIn);
        }
        Ok(tx)
    }

    /// # Errors
    /// Refuse a signed-in requester, an uninitialized workshop or a full budget.
    pub async fn start(&self, requester: &Requester, purpose: Purpose) -> Result<Started, Error> {
        self.start_for(requester, purpose, &requester.browser).await
    }

    async fn start_for(
        &self,
        requester: &Requester,
        purpose: Purpose,
        browser_bucket: &[u8; 32],
    ) -> Result<Started, Error> {
        let mut tx = self.signed_out().await?;
        if !limits::start(&mut tx, self.installation, browser_bucket).await? {
            tx.commit().await?;
            return Err(Error::Limited);
        }
        let started = store::create(&mut tx, self, requester, purpose).await?;
        tx.commit().await?;
        Ok(started)
    }

    /// # Errors
    /// Only the original browser and tab can inspect this purpose's request.
    pub async fn status(
        &self,
        requester: &Requester,
        id: Uuid,
        purpose: Purpose,
    ) -> Result<State, Error> {
        let mut tx = self.begin().await?;
        let (state, approver, key) = store::status(&mut tx, self, requester, id, purpose).await?;
        if state == State::Approved {
            self.hold_approver(&mut tx, approver.zip(key).ok_or(Error::Unavailable)?)
                .await?;
        }
        if !limits::poll(&mut tx, id).await? {
            return Err(Error::Limited);
        }
        tx.commit().await?;
        Ok(state)
    }

    // An approval follows the original session, never a replacement login by
    // the same person. Reuse the exact issuer and credential checks of sign-in.
    async fn hold_approver(
        &self,
        tx: &mut Transaction<'_>,
        (id, key): (Uuid, Uuid),
    ) -> Result<Session, Error> {
        let record = browser_sessions::management::approving_session(
            (&mut *tx).into(),
            self.installation,
            id,
        )
        .await?
        .ok_or(Error::Unavailable)?;
        let caller = session::bind(self.host, Session::from_record(self.installation, record))
            .ok_or(Error::Unavailable)?;
        if !caller
            .hold_with_confirmation(tx, permissions::Action::ViewWorkshop, Some(key))
            .await?
        {
            return Err(Error::Unavailable);
        }
        Ok(caller.session)
    }

    /// # Errors
    /// Cancel only a live, unconsumed request with both initiating proofs.
    pub async fn cancel(
        &self,
        requester: &Requester,
        id: Uuid,
        purpose: Purpose,
    ) -> Result<(), Error> {
        let mut tx = self.begin().await?;
        store::cancel(&mut tx, self, requester, id, purpose).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn personal(&self, tx: &mut Transaction<'_>) -> Result<Session, Error> {
        let caller = session::presented(self.host, self.headers, (&mut *tx).into())
            .await?
            .ok_or(Error::Denied)?;
        if !caller.session.personal()
            || !crate::matches_profile(self.headers, caller.session.profile_id)
            || !caller.hold(tx, permissions::Action::ViewWorkshop).await?
        {
            return Err(Error::Denied);
        }
        Ok(caller.session)
    }

    /// # Errors
    /// Only a personal browser may look up a code. Invalid and ended codes
    /// have the same outcome and use the same attempt budget.
    pub async fn review(&self, code: &str) -> Result<Review, Error> {
        let mut tx = self.begin().await?;
        let caller = self.personal(&mut tx).await?;
        // A narrower refusal must not roll back the broader attempt counters.
        // Storage failures still abort the entire transaction.
        if !limits::lookup(&mut tx, self.installation, caller.profile_id).await? {
            tx.commit().await?;
            return Err(Error::Limited);
        }
        let Some(mut review) = store::find(&mut tx, self, code, caller.id).await? else {
            tx.commit().await?;
            return Err(Error::Unavailable);
        };
        if !limits::challenge(&mut tx, review.id).await? {
            tx.commit().await?;
            return Err(Error::Limited);
        }
        review.challenge = proof::challenge(self.host, &mut tx, caller.profile_id).await?;
        tx.commit().await?;
        Ok(review)
    }

    /// # Errors
    /// Refuse stale authority, a different browser, or an already decided request.
    pub async fn deny(&self, review: &Review) -> Result<(), Error> {
        let mut tx = self.begin().await?;
        let caller = self.personal(&mut tx).await?;
        if review.approver != caller.id || review.origin != self.origin {
            return Err(Error::Denied);
        }
        store::decide(&mut tx, self, review, None, &caller).await?;
        tx.commit().await?;
        Ok(())
    }
}
