//! Real Workshop HTTP handlers, real machine HTTPS and real provider callbacks.
//! Distinct public registrations share a disposable private loopback address.

mod enrollment;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use prism3d_host_db::{Pool, query_pool};
use sea_query::Query;
use test_support::HostDatabase;
use tokio::task::JoinHandle;

use super::*;
use crate::browser_sessions::{self, Mode, Proof, installation_id};
use crate::cookie::Way;
use crate::sign_in::{Target, authorize, checked_session};
use crate::{Host, Product};

struct Site {
    host: Host,
    url: String,
    listener: JoinHandle<()>,
    _database: HostDatabase,
}

impl Site {
    async fn new(running: &Running, owner: u8, origin: &str) -> Self {
        let db = HostDatabase::start().await;
        let host = Host {
            product: Product::Prism3D,
            pool: db.pool.clone(),
            grant_fences: Default::default(),
            session_key: Arc::new([owner; 32]),
            public_url: origin.into(),
            providers: Default::default(),
            hosted_approvals: Some(Arc::new(running.workshop_client(owner, origin))),
            http: Client::new(),
            login_index: None,
            web_index: None,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = crate::sign_in::hosted_fixture_routes(host.clone(), running.server.client());
        let listener = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            host,
            url,
            listener,
            _database: db,
        }
    }

    fn post(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        Client::new()
            .post(format!("{}/login/hosted/{path}", self.url))
            .header("X-Prism3D-Hosted-Action", "browser")
            .header(header::ORIGIN, &self.host.public_url)
            .json(&body)
    }

    async fn start(&self, provider: &str, seed: u8) -> Attempt {
        let tab = tab(seed);
        self.begin(
            tab.clone(),
            json!({
                "provider": provider, "tab_proof": tab, "remember": false,
                "next": "/projects?from=sign-in",
            }),
        )
        .await
    }

    async fn begin(&self, tab: String, body: Value) -> Attempt {
        let response = self.post("start", body).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let browser = cookie_pair(&response);
        let body: Value = response.json().await.unwrap();
        Attempt {
            id: body["id"].clone(),
            tab,
            browser,
            link: HostedLink {
                url: Url::parse(body["review_url"].as_str().unwrap()).unwrap(),
                comparison_code: body["comparison_code"].as_str().unwrap().into(),
            },
        }
    }
}

impl Drop for Site {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

struct Attempt {
    id: Value,
    tab: String,
    browser: String,
    link: HostedLink,
}

impl Attempt {
    fn post(&self, site: &Site, path: &str, tab: &str) -> reqwest::RequestBuilder {
        site.post(path, json!({"id":self.id,"tab_proof":tab}))
            .header(header::COOKIE, &self.browser)
    }
}

fn tab(seed: u8) -> String {
    URL_SAFE_NO_PAD.encode([seed; 32])
}

fn cookie_pair(response: &Response) -> String {
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split_once(';')
        .unwrap()
        .0
        .into()
}

async fn confirm(link: &HostedLink, provider: &str, running: &Running, fixture: &Fixture) {
    let handle = link.url.path_segments().unwrap().next_back().unwrap();
    let url = running
        .origin()
        .join(&format!("/approvals/start/{handle}/{provider}"))
        .unwrap();
    let callback = provider_callback(url, running, fixture).await;
    let confirmation = callback.review(running).await;
    let response = callback
        .confirm(
            running,
            confirmation,
            &running.origin().origin().ascii_serialization(),
            &link.comparison_code,
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
}

// The production link and invitation flows are tested separately. For the
// returning path, seed an already-linked local member from a real broker
// subject instead of giving sign-in permission to the provider registration.
async fn linked(
    site: &Site,
    owner: u8,
    role: &str,
    provider: &str,
    running: &Running,
    fixture: &Fixture,
) -> Uuid {
    let proof = signed_fixture_identity(site, owner, provider, running, fixture).await;
    let profile = Uuid::new_v4();
    let pool = &site.host.pool;
    add_profile(pool, profile, role).await;
    let link = Query::insert()
        .into_table("hosted_identity_links")
        .columns(["id", "registration_id", "issuer", "subject", "profile_id"])
        .values_panic([
            Uuid::new_v4().into(),
            proof.installation().uuid().into(),
            proof.issuer().into(),
            proof.subject().0.into(),
            profile.into(),
        ])
        .take();
    query_pool!(pool, link, query_with, execute).unwrap();
    profile
}

async fn signed_fixture_identity(
    site: &Site,
    owner: u8,
    provider: &str,
    running: &Running,
    fixture: &Fixture,
) -> VerifiedApproval {
    let workshop = site.host.hosted_approvals.as_ref().unwrap();
    let now = || clock_time(&fixture.clock);
    let browser = BrowserProof::from_bytes([19; 32]);
    let tab = TabProof::from_bytes([20; 32]);
    let mut pending = workshop
        .start(ApprovalPurpose::SignIn, &browser, &tab, now(), None)
        .unwrap();
    let registration = workshop_registration(owner, &site.host.public_url);
    let link = running
        .broker
        .register(&registration, pending.request())
        .await
        .unwrap();
    confirm(&link, provider, running, fixture).await;
    let result = workshop
        .poll(&pending, now())
        .unwrap()
        .retrieve(&running.server.client())
        .await
        .unwrap()
        .unwrap();
    workshop
        .finish(&mut pending, result, &browser, &tab, now())
        .unwrap()
}

fn workshop_registration(owner: u8, site: &str) -> RegisteredWorkshop {
    workshop(owner, site)
}

async fn add_profile(pool: &Pool, id: Uuid, role: &str) {
    let profile = Query::insert()
        .into_table("profiles")
        .columns(["id", "name", "workshop_role"])
        .values_panic([id.into(), "Existing member".into(), role.into()])
        .take();
    query_pool!(pool, profile, query_with, execute).unwrap();
}

async fn complete(site: &Site, attempt: &Attempt, profile: Uuid, role: &str) {
    let response = attempt
        .post(site, "poll", &attempt.tab)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_session(site, response, profile, role).await;
    assert_eq!(
        attempt
            .post(site, "poll", &attempt.tab)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::GONE
    );
}

async fn assert_session(site: &Site, response: Response, profile: Uuid, role: &str) {
    let session = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok()?.split_once(';').map(|(pair, _)| pair))
        .find(|pair| {
            pair.split_once('=')
                .is_some_and(|(name, _)| name == "prism3d_session")
        })
        .unwrap();
    let mut headers = http::HeaderMap::new();
    headers.insert(header::COOKIE, session.parse().unwrap());
    assert_eq!(
        checked_session(&site.host, &headers)
            .await
            .unwrap()
            .unwrap()
            .profile_id,
        profile
    );
    assert_eq!(
        authorize(&site.host, &headers, Target::Profile)
            .await
            .unwrap()
            .headers()["x-prism3d-role"],
        role
    );
    if role == "admin" {
        let invite = Client::new()
            .post(format!("{}/api/people/invites", site.url))
            .headers(headers)
            .send()
            .await
            .unwrap();
        assert_eq!(invite.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(
        response.json::<Value>().await.unwrap()["next"],
        "/projects?from=sign-in"
    );
}

async fn working_broker() -> (Fixture, Running) {
    let fixture = Fixture::new().await;
    fixture.clock.store(0, Ordering::Relaxed);
    let running = fixture.start(tls::Loopback::bind().await).await;
    (fixture, running)
}

#[tokio::test]
async fn each_workshop_http_flow_uses_its_own_profile_and_tab() {
    let (fixture, running) = working_broker().await;
    let home = Site::new(&running, 2, HOME_ORIGIN).await;
    let club = Site::new(&running, 3, CLUB_ORIGIN).await;
    let home_profile = linked(&home, 2, "admin", "google", &running, &fixture).await;
    let club_profile = linked(&club, 3, "user", "google", &running, &fixture).await;
    let first = home.start("google", 6).await;
    let second = club.start("google", 7).await;
    let parallel = home.start("google", 8).await;
    assert_ne!(first.id, parallel.id);
    assert_eq!(
        first
            .post(&home, "poll", &parallel.tab)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        first
            .post(&club, "poll", &first.tab)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::GONE
    );
    assert_eq!(
        parallel
            .post(&home, "cancel", &parallel.tab)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    confirm(&first.link, "google", &running, &fixture).await;
    confirm(&second.link, "google", &running, &fixture).await;
    complete(&home, &first, home_profile, "admin").await;
    complete(&club, &second, club_profile, "user").await;
}

#[tokio::test]
async fn github_uses_the_same_local_return_flow_without_google_assumptions() {
    let (fixture, running) = working_broker().await;
    let home = Site::new(&running, 2, HOME_ORIGIN).await;
    let profile = linked(&home, 2, "user", "github", &running, &fixture).await;
    let attempt = home.start("github", 5).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    complete(&home, &attempt, profile, "user").await;
}

#[tokio::test]
async fn an_unavailable_broker_does_not_revoke_local_passkey_access() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let session = local_passkey_session(&site.host).await;
    running.server.stop().await;
    let response = site
        .post(
            "start",
            json!({"provider":"google","tab_proof":tab(6),"remember":false}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        checked_session(&site.host, &session)
            .await
            .unwrap()
            .is_some()
    );
    let invite = Client::new()
        .post(format!("{}/api/people/invites", site.url))
        .headers(session)
        .send()
        .await
        .unwrap();
    assert_eq!(invite.status(), StatusCode::CREATED);
}

async fn local_passkey_session(host: &Host) -> http::HeaderMap {
    let pool = &host.pool;
    let profile = Uuid::new_v4();
    let passkey = Uuid::new_v4();
    add_profile(pool, profile, "admin").await;
    let insert = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            passkey.into(),
            profile.into(),
            passkey.as_bytes().to_vec().into(),
            json!({}).into(),
            "Local passkey".into(),
        ])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
    let mut tx = pool.begin().await.unwrap();
    let session = browser_sessions::issue(
        &mut tx,
        Proof {
            installation_id: installation_id(&host.session_key),
            profile_id: profile,
            access_version: 0,
            direct_proof_at: Some(Utc::now()),
            way: Way::Passkey(passkey),
        },
        Mode::Personal,
        Utc::now(),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut headers = http::HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("prism3d_session={}", session.secret.to_cookie())
            .parse()
            .unwrap(),
    );
    headers
}
