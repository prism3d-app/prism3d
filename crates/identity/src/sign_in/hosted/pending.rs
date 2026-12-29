use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, StatusCode};
use chrono::Utc;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use super::error::{UNAVAILABLE, approval_error, completion_error, enrollment_error, link_error};
use super::{ApiError, ApiResult, NewMember, Started};
use crate::Host;
use crate::browser_sessions::Mode;
use crate::hosted_approval::enrollment::{Enrollment, Signup};
use crate::hosted_approval::linking::{LinkApproval, Linked};
use crate::hosted_approval::workshop::{CompletedSignIn, ReturningApproval};
use crate::hosted_approval::{
    ApprovalHttp, ApprovalRequest, BrowserProof, HostedApprovals, OutboundPoll, RequestId,
    ResultId, RetrievedApproval, ServerTime, TabProof,
};

const MAX_OPERATIONS: usize = 128;
const MAX_STARTS_PER_MINUTE: usize = 60;
const START_WINDOW: Duration = Duration::from_secs(60);
const POLL_GAP: Duration = Duration::from_secs(2);
const ENDED: ApiError = ApiError::Status(StatusCode::GONE);
const BUSY: ApiError = ApiError::Status(StatusCode::TOO_MANY_REQUESTS);

#[derive(Clone)]
pub(super) struct Flow {
    pub host: Host,
    http: Arc<ApprovalHttp>,
    slots: Arc<Mutex<HashMap<RequestId, Slot>>>,
    starts: Arc<Mutex<VecDeque<Instant>>>,
    capacity: Arc<Semaphore>,
}

#[derive(Clone)]
pub(super) struct Slot {
    deadline: ServerTime,
    pub(super) surface: Surface,
    record: Arc<Mutex<Record>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Surface {
    SignIn,
    Settings,
}

struct Record {
    operation: Operation,
    next: String,
    next_poll: Instant,
    _permit: OwnedSemaphorePermit,
}

pub(super) enum Progress {
    Waiting,
    Passkey(serde_json::Value),
    Linked(Linked),
    SignedIn {
        signed_in: CompletedSignIn,
        next: String,
    },
}

impl Flow {
    pub fn new(host: Host) -> reqwest::Result<Self> {
        Ok(Self::with_transport(host, ApprovalHttp::new()?))
    }

    pub(super) fn with_transport(host: Host, http: ApprovalHttp) -> Self {
        Self {
            host,
            http: Arc::new(http),
            slots: Arc::default(),
            starts: Arc::default(),
            capacity: Arc::new(Semaphore::new(MAX_OPERATIONS)),
        }
    }

    pub async fn reserve(&self) -> ApiResult<OwnedSemaphorePermit> {
        // Count refused/outage attempts too; those do not keep a pending slot.
        let mut starts = self.starts.lock().await;
        let instant = Instant::now();
        while starts
            .front()
            .is_some_and(|start| instant.duration_since(*start) >= START_WINDOW)
        {
            starts.pop_front();
        }
        if starts.len() >= MAX_STARTS_PER_MINUTE {
            return Err(BUSY);
        }
        starts.push_back(instant);
        drop(starts);
        let now = now();
        self.slots
            .lock()
            .await
            .retain(|_, slot| slot.deadline > now);
        self.capacity
            .clone()
            .try_acquire_owned()
            .map_err(|error| match error {
                tokio::sync::TryAcquireError::NoPermits => BUSY,
                tokio::sync::TryAcquireError::Closed => UNAVAILABLE,
            })
    }

    pub async fn register(&self, request: &ApprovalRequest, provider: &str) -> ApiResult<Started> {
        let mut link = self
            .client()?
            .register(request, now(), &self.http)
            .await
            .map_err(approval_error)?;
        link.url.query_pairs_mut().append_pair("provider", provider);
        Ok(Started {
            id: request.id(),
            review_url: link.url.into(),
            comparison_code: link.comparison_code,
            expires_at: request.expires_at().unix_seconds(),
        })
    }

    pub async fn insert(&self, operation: Operation, next: String, permit: OwnedSemaphorePermit) {
        let id = operation.request().id();
        let deadline = operation.request().expires_at();
        self.slots.lock().await.insert(
            id,
            Slot {
                deadline,
                surface: operation.surface(),
                record: Arc::new(Mutex::new(Record {
                    operation,
                    next,
                    next_poll: Instant::now(),
                    _permit: permit,
                })),
            },
        );
    }

    pub async fn get(&self, id: RequestId) -> ApiResult<Slot> {
        self.slots
            .lock()
            .await
            .get(&id)
            .filter(|slot| slot.deadline > now())
            .cloned()
            .ok_or(ENDED)
    }

    pub async fn remove(&self, id: RequestId) {
        self.slots.lock().await.remove(&id);
    }

    pub async fn poll(
        &self,
        slot: &Slot,
        browser: &BrowserProof,
        tab: &TabProof,
        headers: &HeaderMap,
    ) -> ApiResult<Progress> {
        let pending = slot
            .record
            .lock()
            .await
            .prepare_poll(&self.host, browser, tab)?;
        // Outbound I/O must not prevent a local cancellation from winning.
        let Some(result) = pending.retrieve(&self.http).await.map_err(approval_error)? else {
            return Ok(Progress::Waiting);
        };
        let mut record = slot.record.lock().await;
        let progress = record
            .accept(&self.host, &result, browser, tab, headers)
            .await?;
        let receipt = match &progress {
            Progress::SignedIn { signed_in, .. } => Some(signed_in.acknowledgement().1),
            Progress::Linked(link) => Some(link.result),
            Progress::Waiting | Progress::Passkey(_) => None,
        };
        if let Some(receipt) = receipt {
            self.terminal(record.operation.request().clone(), Some(receipt));
        }
        Ok(progress)
    }

    pub async fn cancel(
        &self,
        slot: &Slot,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> ApiResult<()> {
        let mut record = slot.record.lock().await;
        record.operation.cancel(&self.host, browser, tab).await?;
        self.terminal(record.operation.request().clone(), None);
        Ok(())
    }

    pub async fn enroll(
        &self,
        slot: &Slot,
        browser: &BrowserProof,
        tab: &TabProof,
        headers: &HeaderMap,
        credential: &RegisterPublicKeyCredential,
    ) -> ApiResult<Progress> {
        let mut record = slot.record.lock().await;
        let Operation::Enroll(enrollment) = &mut record.operation else {
            return Err(super::DENIED);
        };
        let signed_in = enrollment
            .complete(&self.host, credential, browser, tab, headers)
            .await
            .map_err(enrollment_error)?;
        self.terminal(
            record.operation.request().clone(),
            Some(signed_in.acknowledgement().1),
        );
        Ok(Progress::SignedIn {
            signed_in,
            next: record.next.clone(),
        })
    }

    fn client(&self) -> ApiResult<&HostedApprovals> {
        self.host.hosted_approvals.as_deref().ok_or(UNAVAILABLE)
    }

    fn terminal(&self, request: ApprovalRequest, result: Option<ResultId>) {
        let Some(client) = self.host.hosted_approvals.clone() else {
            return;
        };
        let http = self.http.clone();
        // The local outcome has committed. No upstream failure may undo it or
        // postpone the browser cookie. Undelivered receipts expire at Identity.
        tokio::spawn(async move {
            let result = match result {
                Some(result) => client.acknowledge(&request, result, now(), &http).await,
                None => client.cancel(&request, now(), &http).await,
            };
            if let Err(error) = result {
                tracing::debug!(%error, "could not report hosted approval outcome");
            }
        });
    }
}

impl Record {
    fn prepare_poll(
        &mut self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> ApiResult<OutboundPoll> {
        self.operation.check_browser(browser, tab)?;
        let now = Instant::now();
        if self.next_poll > now {
            return Err(BUSY);
        }
        let poll = self.operation.poll(host, browser, tab)?;
        self.next_poll = now + POLL_GAP;
        Ok(poll)
    }

    async fn accept(
        &mut self,
        host: &Host,
        reply: &RetrievedApproval,
        browser: &BrowserProof,
        tab: &TabProof,
        headers: &HeaderMap,
    ) -> ApiResult<Progress> {
        match &mut self.operation {
            Operation::Return(pending) => {
                let signed_in = pending
                    .complete(host, reply, browser, tab, headers)
                    .await
                    .map_err(completion_error)?;
                Ok(Progress::SignedIn {
                    signed_in,
                    next: self.next.clone(),
                })
            }
            Operation::Enroll(enrollment) => {
                let options = enrollment
                    .accept_approval(host, reply, browser, tab)
                    .map_err(enrollment_error)?;
                Ok(Progress::Passkey(options))
            }
            Operation::Link(link) => link
                .complete(host, headers, reply, browser, tab)
                .await
                .map(Progress::Linked)
                .map_err(link_error),
        }
    }
}

pub(super) enum Operation {
    Return(ReturningApproval),
    Enroll(Box<Enrollment>),
    Link(Box<LinkApproval>),
}

impl Operation {
    pub async fn start(
        host: &Host,
        enrollment: Option<NewMember>,
        mode: Mode,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> ApiResult<Self> {
        if let Some(new) = enrollment {
            let signup = Signup {
                purpose: new.purpose.into(),
                code: &new.code,
                name: &new.name,
            };
            return Enrollment::start(host, signup, mode, browser, tab)
                .await
                .map(Box::new)
                .map(Self::Enroll)
                .map_err(enrollment_error);
        }
        ReturningApproval::start(host, mode, browser, tab)
            .await
            .map(Self::Return)
            .map_err(completion_error)
    }

    pub fn request(&self) -> &ApprovalRequest {
        match self {
            Self::Return(op) => op.request(),
            Self::Enroll(op) => op.request(),
            Self::Link(op) => op.request(),
        }
    }

    fn surface(&self) -> Surface {
        match self {
            Self::Return(_) | Self::Enroll(_) => Surface::SignIn,
            Self::Link(_) => Surface::Settings,
        }
    }

    fn check_browser(&self, browser: &BrowserProof, tab: &TabProof) -> ApiResult<()> {
        match self {
            Self::Return(op) => op.check_browser(browser, tab),
            Self::Enroll(op) => op.check_browser(browser, tab),
            Self::Link(op) => op.check_browser(browser, tab),
        }
        .map_err(approval_error)
    }

    fn poll(&self, host: &Host, browser: &BrowserProof, tab: &TabProof) -> ApiResult<OutboundPoll> {
        match self {
            Self::Return(op) => op.poll(host).map_err(completion_error),
            Self::Enroll(op) => op.poll(host).map_err(enrollment_error),
            Self::Link(op) => op.poll(host, browser, tab).map_err(link_error),
        }
    }

    pub async fn cancel(
        &mut self,
        host: &Host,
        browser: &BrowserProof,
        tab: &TabProof,
    ) -> ApiResult<()> {
        match self {
            Self::Return(op) => op
                .cancel(host, browser, tab)
                .await
                .map_err(completion_error),
            Self::Enroll(op) => op
                .cancel(host, browser, tab)
                .await
                .map_err(enrollment_error),
            Self::Link(op) => op.cancel(host, browser, tab).await.map_err(link_error),
        }
    }
}

fn now() -> ServerTime {
    ServerTime::from_unix_seconds(u64::try_from(Utc::now().timestamp()).unwrap_or_default())
}

#[cfg(test)]
mod tests;
