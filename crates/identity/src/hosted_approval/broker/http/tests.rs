//! Exercise the real router, Workshop client and file-backed store over disposable TLS.

mod browser;
mod config;
mod machine;
mod poll;
mod upstream;
mod workshop_flow;

use std::{
    collections::BTreeMap,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use http::{StatusCode, header};
use jsonwebtoken::EncodingKey;
use reqwest::{Client, Response};
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use tempfile::TempDir;
use url::Url;
use uuid::Uuid;

use super::{BrokerHttp, HostedLink, InstallationRegistration, Providers};
use crate::hosted_approval::{
    ApprovalError, ApprovalHttp, ApprovalPurpose, BrokerTrust, BrowserProof, HostedApprovals,
    InstallationId, InstallationKey, PendingApproval, RetrievedApproval, ServerTime, TabProof,
    VerifiedApproval, WorkshopOrigin,
    broker::{ApprovalSigner, BrokerStore, RegisteredWorkshop},
    tests::{broker::keys, https::tls},
    token::assertion_header,
};
use upstream::Fake;

const KID: &str = "same-label";
const HOME_ORIGIN: &str = "https://home.workshop.invalid";
const CLUB_ORIGIN: &str = "https://club.workshop.invalid";
const NOW: u64 = 1000;

struct Fixture {
    provider: Fake,
    dir: TempDir,
    clock: Arc<AtomicU64>,
}

impl Fixture {
    async fn new() -> Self {
        let clock = Arc::new(AtomicU64::new(NOW));
        Self {
            provider: Fake::start(Arc::clone(&clock)).await,
            dir: TempDir::new().unwrap(),
            clock,
        }
    }

    async fn start(&self, listener: tls::Loopback) -> Running {
        let origin = url(listener.address);
        let pool = SqlitePool::connect_with(
            SqliteConnectOptions::new()
                .create_if_missing(true)
                .filename(self.dir.path().join("broker.db")),
        )
        .await
        .unwrap();
        let store = BrokerStore::open(pool.clone()).await.unwrap();
        let signer = ApprovalSigner::new(origin, "result".into(), keys(4).0).unwrap();
        let clock = Arc::clone(&self.clock);
        let broker = BrokerHttp::with_providers(
            store,
            signer,
            vec![registration(2, HOME_ORIGIN), registration(3, CLUB_ORIGIN)],
            self.provider.providers(),
            move || clock_time(&clock),
        )
        .unwrap();
        let server = listener.serve(broker.router());
        Running {
            server,
            broker,
            pool,
        }
    }

    async fn restart(&self, previous: Running) -> Running {
        let port = previous.server.address().port();
        previous.server.stop().await;
        drop(previous.broker);
        previous.pool.close().await;
        self.start(tls::Loopback::bind_port(port).await).await
    }
}

struct Running {
    server: tls::Server,
    broker: BrokerHttp,
    pool: SqlitePool,
}

impl Running {
    fn client(&self) -> Client {
        self.server.client().0
    }

    fn origin(&self) -> Url {
        url(self.server.address())
    }

    fn prepare(
        &self,
        owner: u8,
        origin: &str,
        deadline: u64,
    ) -> (HostedApprovals, PendingApproval, BrowserProof, TabProof) {
        let host = self.workshop_client(owner, origin);
        let browser = BrowserProof::from_bytes([5; 32]);
        let tab = TabProof::from_bytes([owner; 32]);
        let pending = host
            .start(
                ApprovalPurpose::SignIn,
                &browser,
                &tab,
                time(NOW),
                Some(time(deadline)),
            )
            .unwrap();
        (host, pending, browser, tab)
    }

    async fn begin(&self, owner: u8, origin: &str, deadline: u64) -> Operation {
        let (host, pending, browser, tab) = self.prepare(owner, origin, deadline);
        let registration = workshop(owner, origin);
        let link = self
            .broker
            .register(&registration, pending.request())
            .await
            .unwrap();
        Operation {
            host,
            pending,
            browser,
            tab,
            link,
        }
    }

    fn workshop_client(&self, owner: u8, origin: &str) -> HostedApprovals {
        let key = InstallationKey::new(KID.into(), keys(owner).0).unwrap();
        let trust = BrokerTrust::new(
            self.origin(),
            self.broker.poll_endpoint().clone(),
            BTreeMap::from([("result".into(), keys(4).1)]),
        )
        .unwrap();
        HostedApprovals::new(
            installation(owner),
            WorkshopOrigin::parse(origin).unwrap(),
            key,
            trust,
        )
    }

    async fn poll_jwt(&self, jwt: &str) -> Response {
        self.client()
            .post(self.broker.poll_endpoint().clone())
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
    }
}

struct Operation {
    host: HostedApprovals,
    pending: PendingApproval,
    browser: BrowserProof,
    tab: TabProof,
    link: HostedLink,
}

impl Operation {
    async fn poll(
        &self,
        client: &ApprovalHttp,
    ) -> Result<Option<RetrievedApproval>, ApprovalError> {
        self.host
            .poll(&self.pending, time(NOW))
            .unwrap()
            .retrieve(client)
            .await
    }

    fn finish(&mut self, result: RetrievedApproval) -> VerifiedApproval {
        self.host
            .finish(
                &mut self.pending,
                result,
                &self.browser,
                &self.tab,
                time(NOW),
            )
            .unwrap()
    }

    fn start_url(&self, provider: &str) -> Url {
        let handle = self.link.url.path_segments().unwrap().next_back().unwrap();
        self.link
            .url
            .join(&format!("/approvals/start/{handle}/{provider}"))
            .unwrap()
    }

    async fn browser_start(
        &self,
        provider: &str,
        running: &Running,
        fixture: &Fixture,
    ) -> Callback {
        provider_callback(self.start_url(provider), running, fixture).await
    }

    fn poll_claims(&self, running: &Running, owner: u8) -> Value {
        json!({
            "iss": installation(owner), "sub": installation(owner), "aud": running.broker.poll_endpoint().as_str(),
            "request_id": self.pending.request().id(), "iat": NOW, "exp": 1020,
            "jti": Uuid::new_v4()
        })
    }
}

async fn provider_callback(start: Url, running: &Running, fixture: &Fixture) -> Callback {
    let launched = running
        .client()
        .post(start)
        .header(
            header::ORIGIN,
            running.origin().origin().ascii_serialization(),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(launched.status(), StatusCode::SEE_OTHER);
    let cookie = launched.headers()[header::SET_COOKIE].to_str().unwrap();
    let (cookie, attrs) = cookie.split_once("; ").unwrap();
    assert_eq!(attrs, "Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300");
    let issued = fixture
        .provider
        .client()
        .get(location(&launched))
        .send()
        .await
        .unwrap();
    assert_eq!(issued.status(), StatusCode::SEE_OTHER);
    Callback {
        url: location(&issued),
        cookie: cookie.to_owned(),
    }
}

struct Callback {
    url: Url,
    cookie: String,
}

impl Callback {
    async fn get(&self, running: &Running) -> Response {
        running
            .client()
            .get(self.url.clone())
            .header(header::COOKIE, &self.cookie)
            .send()
            .await
            .unwrap()
    }

    async fn review(&self, running: &Running) -> Url {
        let response = self.get(running).await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        let url = location(&response);
        assert_eq!(url.query(), None, "the provider response is not relayed");
        let page = running
            .client()
            .get(url.clone())
            .header(header::COOKIE, &self.cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        url
    }

    async fn confirm(&self, running: &Running, url: Url, origin: &str, code: &str) -> Response {
        running
            .client()
            .post(url)
            .header(header::COOKIE, &self.cookie)
            .header(header::ORIGIN, origin)
            .form(&[("comparison_code", code)])
            .send()
            .await
            .unwrap()
    }
}

fn location(response: &Response) -> Url {
    response
        .url()
        .join(response.headers()[header::LOCATION].to_str().unwrap())
        .unwrap()
}

fn url(address: SocketAddr) -> Url {
    Url::parse(&format!("https://identity.invalid:{}/", address.port())).unwrap()
}

fn installation(id: u8) -> InstallationId {
    InstallationId::from_uuid(Uuid::from_bytes([id; 16]))
}

fn workshop(id: u8, origin: &str) -> RegisteredWorkshop {
    RegisteredWorkshop::verified(installation(id), WorkshopOrigin::parse(origin).unwrap())
}

fn registration(id: u8, origin: &str) -> InstallationRegistration {
    InstallationRegistration::new(
        workshop(id, origin),
        BTreeMap::from([(KID.into(), keys(id).1)]),
    )
    .unwrap()
}

fn time(seconds: u64) -> ServerTime {
    ServerTime::from_unix_seconds(seconds)
}

fn clock_time(clock: &AtomicU64) -> ServerTime {
    let seconds = clock.load(Ordering::Relaxed);
    if seconds != 0 {
        return time(seconds);
    }
    // An integrated Workshop uses its wall clock, unlike the broker-only tests.
    crate::hosted_approval::server_time(chrono::Utc::now())
}

fn poll_jwt(claims: &Value, key: &EncodingKey) -> String {
    jsonwebtoken::encode(
        &assertion_header("prism3d-installation-poll+jwt", KID),
        claims,
        key,
    )
    .unwrap()
}

async fn approve(
    op: &Operation,
    provider: &str,
    running: &Running,
    fixture: &Fixture,
) -> RetrievedApproval {
    let callback = op.browser_start(provider, running, fixture).await;
    let confirm = callback.review(running).await;
    let response = callback
        .confirm(
            running,
            confirm,
            &running.origin().origin().ascii_serialization(),
            &op.link.comparison_code,
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    op.poll(&running.server.client())
        .await
        .unwrap()
        .expect("signed approval")
}

#[tokio::test]
async fn the_same_online_account_has_a_distinct_subject_per_installation_and_issuer() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let mut home = running.begin(2, HOME_ORIGIN, 1300).await;
    let mut club = running.begin(3, CLUB_ORIGIN, 1300).await;
    let mut github = running.begin(2, HOME_ORIGIN, 1300).await;
    let github_value = approve(&github, "github", &running, &fixture).await;
    let club_value = approve(&club, "google", &running, &fixture).await;
    let home_value = approve(&home, "google", &running, &fixture).await;
    let home_proof = home.finish(home_value);
    let club_proof = club.finish(club_value);
    let github_proof = github.finish(github_value);
    assert_eq!(home_proof.installation(), installation(2));
    assert_eq!(club_proof.installation(), installation(3));
    assert_ne!(home_proof.subject(), club_proof.subject());
    assert_ne!(home_proof.subject(), github_proof.subject());
    assert_eq!(home_proof.authenticated_at(), Some(time(997)));
    assert_eq!(github_proof.authenticated_at(), None);

    let running = fixture.restart(running).await;
    let mut again = running.begin(2, HOME_ORIGIN, 1300).await;
    let again_value = approve(&again, "github", &running, &fixture).await;
    assert_eq!(
        again.finish(again_value).subject(),
        github_proof.subject(),
        "a renamed GitHub login retains its numeric identity"
    );
}
