use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, StatusCode};
use chrono::Utc;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use super::error::{UNAVAILABLE, approval_error, completion_error, enrollment_error};
use super::{ApiError, ApiResult, NewMember, Started};
use crate::Host;
use crate::browser_sessions::Mode;
use crate::hosted_approval::enrollment::{Enrollment, Signup};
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
    record: Arc<Mutex<Record>>,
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
        if let Progress::SignedIn { signed_in, .. } = &progress {
            self.terminal(
                record.operation.request().clone(),
                Some(signed_in.acknowledgement().1),
            );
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
        let poll = self.operation.poll(host)?;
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
        }
    }
}

pub(super) enum Operation {
    Return(ReturningApproval),
    Enroll(Box<Enrollment>),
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
        }
    }

    fn check_browser(&self, browser: &BrowserProof, tab: &TabProof) -> ApiResult<()> {
        match self {
            Self::Return(op) => op.check_browser(browser, tab),
            Self::Enroll(op) => op.check_browser(browser, tab),
        }
        .map_err(approval_error)
    }

    fn poll(&self, host: &Host) -> ApiResult<OutboundPoll> {
        match self {
            Self::Return(op) => op.poll(host).map_err(completion_error),
            Self::Enroll(op) => op.poll(host).map_err(enrollment_error),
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
        }
    }
}

fn now() -> ServerTime {
    ServerTime::from_unix_seconds(u64::try_from(Utc::now().timestamp()).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use axum::{Json, extract::State, http::header};
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use jsonwebtoken::{DecodingKey, EncodingKey};
    use p256::{SecretKey, pkcs8::EncodePrivateKey};
    use test_support::HostDatabase;
    use uuid::Uuid;

    use super::*;
    use crate::Product;
    use crate::hosted_approval::{BrokerTrust, InstallationId, InstallationKey, WorkshopOrigin};
    use crate::sign_in::hosted::{Attempt, BROWSER_ACTION, cookie_name, poll};

    const ORIGIN: &str = "https://workshop.invalid";

    fn host(db: &HostDatabase) -> Host {
        Host {
            product: Product::Prism3D,
            pool: db.pool.clone(),
            grant_fences: Default::default(),
            session_key: [1; 32].into(),
            public_url: ORIGIN.into(),
            providers: Default::default(),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            login_index: None,
            web_index: None,
        }
    }

    async fn age_start_window(flow: &Flow) {
        // The limiter uses std::time; age its observations without sleeping.
        for start in &mut *flow.starts.lock().await {
            *start -= Duration::from_secs(60);
        }
    }

    async fn reserve_batch(flow: &Flow, count: usize) -> Vec<OwnedSemaphorePermit> {
        let mut permits = Vec::with_capacity(count);
        for _ in 0..count {
            permits.push(flow.reserve().await.unwrap());
        }
        permits
    }

    #[tokio::test]
    async fn starts_are_bounded_by_recent_attempts_and_live_capacity_independently() {
        let db = HostDatabase::start().await;
        let flow = Flow::new(host(&db)).unwrap();
        // A start that doesn't finish retains no slot but still costs one attempt.
        drop(reserve_batch(&flow, 60).await);
        assert!(matches!(
            flow.reserve().await,
            Err(ApiError::Status(StatusCode::TOO_MANY_REQUESTS))
        ));

        let mut held = Vec::new();
        for batch in [60, 60, 8] {
            age_start_window(&flow).await;
            held.extend(reserve_batch(&flow, batch).await);
        }
        assert!(matches!(
            flow.reserve().await,
            Err(ApiError::Status(StatusCode::TOO_MANY_REQUESTS))
        ));
        drop(held.pop().unwrap());
        assert!(flow.reserve().await.is_ok());
    }

    fn offline_approval_client() -> HostedApprovals {
        let installation = SecretKey::from_slice(&[2; 32]).unwrap();
        let broker = SecretKey::from_slice(&[3; 32]).unwrap();
        HostedApprovals::new(
            InstallationId::from_uuid(Uuid::from_u128(1)),
            WorkshopOrigin::parse(ORIGIN).unwrap(),
            InstallationKey::new(
                "installation".into(),
                EncodingKey::from_ec_der(installation.to_pkcs8_der().unwrap().as_bytes()),
            )
            .unwrap(),
            BrokerTrust::new(
                "https://identity.invalid/".parse().unwrap(),
                "https://identity.invalid/approvals/poll".parse().unwrap(),
                [(
                    "broker".into(),
                    DecodingKey::from_ec_der(&broker.public_key().to_sec1_bytes()),
                )]
                .into(),
            )
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn a_poll_sets_a_two_second_gap_and_pacing_requires_both_proofs() {
        let db = HostDatabase::start().await;
        let mut host = host(&db);
        host.hosted_approvals = Some(Arc::new(offline_approval_client()));
        let flow = Flow::new(host).unwrap();
        let browser = BrowserProof::from_bytes([4; 32]);
        let tab = TabProof::from_bytes([5; 32]);
        let permit = flow.reserve().await.unwrap();
        let operation = Operation::start(&flow.host, None, Mode::Shared, &browser, &tab)
            .await
            .unwrap();
        let id = operation.request().id();
        flow.insert(operation, "/".into(), permit).await;
        let slot = flow.get(id).await.unwrap();
        {
            let mut record = slot.record.lock().await;
            let before = Instant::now();
            assert!(record.prepare_poll(&flow.host, &browser, &tab).is_ok());
            let gap = Duration::from_secs(2);
            assert!((before + gap..=Instant::now() + gap).contains(&record.next_poll));
            // Hold the slot inside its pacing window regardless of scheduler delays.
            record.next_poll = Instant::now() + Duration::from_secs(300);
        }

        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
        headers.insert(BROWSER_ACTION, "browser".parse().unwrap());
        headers.insert(
            header::COOKIE,
            format!("{}={}", cookie_name(id), URL_SAFE_NO_PAD.encode([4; 32]))
                .parse()
                .unwrap(),
        );
        let attempt = |seed| {
            Json(Attempt {
                id,
                tab_proof: URL_SAFE_NO_PAD.encode([seed; 32]),
            })
        };
        assert!(matches!(
            poll(State(flow.clone()), headers.clone(), attempt(6)).await,
            Err(ApiError::Status(StatusCode::FORBIDDEN))
        ));
        let paced = poll(State(flow.clone()), headers, attempt(5))
            .await
            .unwrap();
        assert_eq!(paced.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(paced.headers()[header::RETRY_AFTER], "2");
        assert_eq!(paced.headers().get(header::SET_COOKIE), None);

        let mut record = slot.record.lock().await;
        record.next_poll = Instant::now();
        assert!(record.prepare_poll(&flow.host, &browser, &tab).is_ok());
    }
}
