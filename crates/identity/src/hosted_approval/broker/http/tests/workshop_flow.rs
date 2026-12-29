//! Real Workshop HTTP handlers, real machine HTTPS and real provider callbacks.
//! Distinct public registrations share a disposable private loopback address.

mod enrollment;
mod settings;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use prism3d_host_db::{Pool, query_pool};
use sea_query::Query;
use test_support::HostDatabase;
use tokio::task::JoinHandle;

use super::*;
use crate::browser_sessions::{self, Mode, Proof, installation_id};
use crate::cookie::Way;
use crate::sign_in::{self, Target, authorize, checked_session};
use crate::{Host, Product};

const ACTION: &str = "x-prism3d-hosted-action";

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
        let app = sign_in::hosted_fixture_routes(host.clone(), running.server.client());
        let (url, listener) = serve(app).await;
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
            .header(ACTION, "browser")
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
        Attempt::started(self.post("start", body).send().await.unwrap(), tab).await
    }
}

impl Attempt {
    async fn started(response: Response, tab: String) -> Self {
        assert_eq!(response.status(), StatusCode::CREATED);
        let browser = cookie_pair(&response);
        let body: Value = response.json().await.unwrap();
        Self {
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

async fn serve(app: axum::Router) -> (String, JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (url, task)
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
    let headers = session_headers(&response);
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

fn session_headers(response: &Response) -> http::HeaderMap {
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
    headers
}

async fn working_broker() -> (Fixture, Running) {
    let fixture = Fixture::new().await;
    fixture.clock.store(0, Ordering::Relaxed);
    let running = fixture.start(tls::Loopback::bind().await).await;
    (fixture, running)
}

async fn status_only(request: reqwest::RequestBuilder, expected: StatusCode) {
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), expected);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    assert!(response.bytes().await.unwrap().is_empty());
}

#[tokio::test]
async fn the_host_router_mounts_hosted_sign_in_only_when_configured() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let mut host = site.host.clone();
    let (url, server) = serve(sign_in::routes(host.clone())).await;
    let client = Client::new();
    let start = |url: &str| {
        client
            .post(format!("{url}/login/hosted/start"))
            .header(ACTION, "browser")
            .header(header::ORIGIN, HOME_ORIGIN)
            .json(&json!({"provider":"google","tab_proof":"short","remember":false}))
    };
    // A configured route rejects the invalid input locally, without contacting Identity.
    status_only(start(&url), StatusCode::BAD_REQUEST).await;
    server.abort();

    host.hosted_approvals = None;
    let (url, server) = serve(sign_in::routes(host)).await;
    for path in ["start", "poll", "cancel", "complete"] {
        status_only(
            client.post(format!("{url}/login/hosted/{path}")),
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    status_only(
        client.get(format!("{url}/api/session/hosted-links")),
        StatusCode::NOT_FOUND,
    )
    .await;
    let response = client
        .post(format!("{url}/login/passkey/options"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.json::<Value>().await.unwrap()["publicKey"]["rpId"],
        "home.workshop.invalid"
    );
    server.abort();
}

#[tokio::test]
async fn hosted_start_requires_the_exact_origin_and_one_explicit_action() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let request = || {
        Client::new()
            .post(format!("{}/login/hosted/start", site.url))
            .json(&json!({"provider":"google","tab_proof":tab(5),"remember":false}))
    };
    let same_origin = || request().header(header::ORIGIN, HOME_ORIGIN);
    let action = || request().header(ACTION, "browser");
    for denied in [
        same_origin(),
        same_origin().header(ACTION, "other"),
        same_origin()
            .header(ACTION, "browser")
            .header(ACTION, "browser"),
        action(),
        action().header(header::ORIGIN, CLUB_ORIGIN),
        action().header(header::ORIGIN, format!("{HOME_ORIGIN}:8443")),
        action()
            .header(header::ORIGIN, HOME_ORIGIN)
            .header(header::ORIGIN, HOME_ORIGIN),
    ] {
        status_only(denied, StatusCode::FORBIDDEN).await;
    }
}

#[tokio::test]
async fn pending_enrollment_rejects_invalid_proofs_and_can_be_cancelled_without_broker_access() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let code = crate::profiles::setup_code(&site.host.pool)
        .await
        .unwrap()
        .unwrap();
    let attempt = site
        .begin(
            tab(5),
            json!({
                "provider": "github", "tab_proof": tab(5), "remember": false,
                "enrollment": {"purpose":"setup", "code":code, "name":"New member"}
            }),
        )
        .await;
    let poll = || site.post("poll", json!({"id":attempt.id,"tab_proof":attempt.tab}));
    let cookie = attempt.browser.split_once('=').unwrap().0;
    for invalid in [
        poll(),
        poll().header(header::COOKIE, format!("{cookie}=short")),
        poll().header(header::COOKIE, format!("{cookie}={}", "!".repeat(43))),
        poll().header(header::COOKIE, format!("{cookie}={}", tab(6))),
        attempt.post(&site, "poll", &tab(6)),
    ] {
        status_only(invalid, StatusCode::FORBIDDEN).await;
    }
    status_only(
        attempt.post(&site, "poll", "short"),
        StatusCode::BAD_REQUEST,
    )
    .await;

    status_only(
        attempt.post(&site, "poll", &attempt.tab),
        StatusCode::ACCEPTED,
    )
    .await;
    let complete = site
        .post(
            "complete",
            json!({
                "id":attempt.id, "tab_proof":attempt.tab,
                "credential":{
                    "id":"", "rawId":"", "type":"public-key",
                    "response":{"attestationObject":"","clientDataJSON":""}
                }
            }),
        )
        .header(header::COOKIE, &attempt.browser);
    status_only(complete, StatusCode::FORBIDDEN).await;

    running.server.stop().await;
    let cancelled = attempt
        .post(&site, "cancel", &attempt.tab)
        .send()
        .await
        .unwrap();
    assert_eq!(cancelled.status(), StatusCode::NO_CONTENT);
    assert_eq!(cookie_pair(&cancelled), format!("{cookie}="));
    status_only(attempt.post(&site, "poll", &attempt.tab), StatusCode::GONE).await;
    assert!(
        crate::profiles::good_code(&site.host.pool, &code)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn an_existing_local_session_cannot_start_or_be_replaced_by_another_profile() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let returning = linked(&site, 2, "user", "google", &running, &fixture).await;
    let attempt = site.start("google", 5).await;
    let session = local_passkey_session(&site.host).await;
    let local_profile = checked_session(&site.host, &session)
        .await
        .unwrap()
        .unwrap()
        .profile_id;
    assert_ne!(local_profile, returning);

    status_only(
        site.post(
            "start",
            json!({"provider":"google","tab_proof":tab(6),"remember":true}),
        )
        .header(header::COOKIE, &session[header::COOKIE]),
        StatusCode::FORBIDDEN,
    )
    .await;
    confirm(&attempt.link, "google", &running, &fixture).await;
    status_only(
        site.post("poll", json!({"id":attempt.id,"tab_proof":attempt.tab}))
            .header(
                header::COOKIE,
                format!(
                    "{}; {}",
                    attempt.browser,
                    session[header::COOKIE].to_str().unwrap()
                ),
            ),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(
        checked_session(&site.host, &session)
            .await
            .unwrap()
            .unwrap()
            .profile_id,
        local_profile
    );
}

#[tokio::test]
async fn a_passkey_lookup_failure_reports_unavailable_without_a_session() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let (url, server) = serve(sign_in::routes(site.host.clone())).await;
    let client = Client::new();
    let options = client
        .post(format!("{url}/login/passkey/options"))
        .send()
        .await
        .unwrap();
    assert_eq!(options.status(), StatusCode::OK);
    let ceremony = cookie_pair(&options);
    // Keep ceremony storage online while making only credential lookup fail.
    let fault = "alter table passkeys rename to unavailable_passkeys";
    match &site.host.pool {
        Pool::Sqlite(pool) => sqlx::query(fault).execute(pool).await.map(|_| ()),
        Pool::Postgres(pool) => sqlx::query(fault).execute(pool).await.map(|_| ()),
    }
    .unwrap();
    let answer = json!({
        "id": "AQ", "rawId": "AQ", "type": "public-key",
        "response": {
            "userHandle": URL_SAFE_NO_PAD.encode(Uuid::from_u128(1).as_bytes()),
            "authenticatorData": "", "clientDataJSON": "", "signature": ""
        }
    });
    let request = || client.post(format!("{url}/login/passkey")).json(&answer);
    let denied = request().send().await.unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert_eq!(denied.headers().get(header::SET_COOKIE), None);
    assert_eq!(denied.json::<Value>().await.unwrap()["error"], "denied");
    let response = request()
        .header(header::COOKIE, ceremony)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "unavailable"
    );
    server.abort();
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
    let pending = site.start("google", 5).await;
    running.server.stop().await;
    status_only(
        site.post(
            "start",
            json!({"provider":"google","tab_proof":tab(6),"remember":false}),
        ),
        StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
    status_only(
        pending.post(&site, "poll", &pending.tab),
        StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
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
    passkey_session(host, "admin").await
}

async fn passkey_session(host: &Host, role: &str) -> http::HeaderMap {
    let pool = &host.pool;
    let profile = Uuid::new_v4();
    let passkey = Uuid::new_v4();
    add_profile(pool, profile, role).await;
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
