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
