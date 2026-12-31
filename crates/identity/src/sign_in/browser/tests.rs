use axum::http::header;
use chrono::{DateTime, Duration};
use prism3d_host_db::{Pool, query_pool};
use reqwest::{Method, Response};
use sea_query::{Expr, ExprTrait, Query};
use serde_json::Value;
use test_support::HostDatabase;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::*;
use crate::Product;
use crate::browser_sessions::{Issued, Proof, installation_id};
use crate::cookie::Way;

mod invitations;
mod management;
mod pairing;
mod recovery;
mod removal;

const PROFILE: Uuid = Uuid::from_u128(1);
const PASSKEY: Uuid = Uuid::from_u128(2);
const ORIGIN: &str = "http://localhost";
const ROUTE: &str = "/api/session/browser";
const RENEW: &str = "/api/session/browser/extend";

struct Workshop {
    host: AppState,
    client: reqwest::Client,
    url: String,
    server: JoinHandle<()>,
    _database: HostDatabase,
}

impl Workshop {
    async fn start() -> Self {
        let database = HostDatabase::start().await;
        save_person(&database.pool, PROFILE, PASSKEY).await;
        let host = app_state(&database.pool);
        let (url, server) = serve(host.clone()).await;
        Self {
            host,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            url,
            server,
            _database: database,
        }
    }

    fn request(&self, method: Method, path: &str, issued: &Issued) -> reqwest::RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.url))
            .header(
                header::COOKIE,
                format!("prism3d_session={}", issued.secret.to_cookie()),
            )
    }

    fn extend(&self, issued: &Issued) -> reqwest::RequestBuilder {
        self.request(Method::POST, RENEW, issued)
            .header(header::ORIGIN, ORIGIN)
            .header(ACTION_HEADER, EXTEND)
    }

    async fn status(&self, issued: &Issued) -> Value {
        window(
            self.request(Method::GET, ROUTE, issued)
                .send()
                .await
                .unwrap(),
        )
        .await
    }

    async fn issue(&self, mode: Mode, ago: Duration) -> Issued {
        self.issue_for(mode, ago, PROFILE, Way::Passkey(PASSKEY))
            .await
    }

    async fn issue_for(&self, mode: Mode, ago: Duration, profile: Uuid, way: Way) -> Issued {
        let now = Utc::now() - ago;
        let version = permissions::version(&self.host.pool, profile)
            .await
            .unwrap()
            .unwrap();
        let mut tx = self.host.pool.begin().await.unwrap();
        let issued = browser_sessions::issue(
            &mut tx,
            Proof {
                installation_id: installation_id(&self.host.session_key),
                profile_id: profile,
                access_version: version,
                way,
                direct_proof_at: Some(now),
            },
            mode,
            now,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        issued
    }
}

impl Drop for Workshop {
    fn drop(&mut self) {
        self.server.abort();
    }
}

fn app_state(pool: &Pool) -> AppState {
    AppState {
        product: Product::Prism3D,
        pool: pool.clone(),
        grant_fences: Default::default(),
        providers: Default::default(),
        hosted_approvals: None,
        session_key: [7; 32].into(),
        public_url: ORIGIN.into(),
        http: reqwest::Client::new(),
        web_index: None,
        login_index: None,
    }
}

async fn serve(host: AppState) -> (String, JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, crate::sign_in::routes(host))
            .await
            .unwrap();
    });
    (url, server)
}

async fn save_person(pool: &Pool, id: Uuid, passkey: Uuid) {
    let profile = Query::insert()
        .into_table("profiles")
        .columns(["id", "name"])
        .values_panic([id.into(), "Fixture user".into()])
        .take();
    query_pool!(pool, profile, query_with, execute).unwrap();
    let key = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            passkey.into(),
            id.into(),
            passkey.as_bytes().to_vec().into(),
            serde_json::json!({}).into(),
            "Fixture passkey".into(),
        ])
        .take();
    query_pool!(pool, key, query_with, execute).unwrap();
}

async fn window(reply: Response) -> Value {
    assert_eq!(reply.status(), StatusCode::OK);
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "private, no-store");
    assert!(!reply.headers().contains_key(header::SET_COOKIE));
    let body: Value = reply.json().await.unwrap();
    assert_eq!(body.as_object().unwrap().len(), 3);
    body
}

fn idle(body: &Value) -> DateTime<Utc> {
    body["idle_deadline"].as_str().unwrap().parse().unwrap()
}

#[tokio::test]
async fn only_the_explicit_activity_request_moves_this_browsers_idle_deadline() {
    let workshop = Workshop::start().await;
    let first = workshop.issue(Mode::Shared, Duration::minutes(7)).await;
    let second = workshop.issue(Mode::Shared, Duration::minutes(5)).await;
    let before = workshop.status(&first).await;
    let other = workshop.status(&second).await;
    assert_eq!(before["mode"], "shared");
    assert_eq!(workshop.status(&first).await, before);
    let update = window(workshop.extend(&first).send().await.unwrap()).await;
    assert!(idle(&update) - idle(&before) >= Duration::minutes(7));
    assert_eq!(update["absolute_deadline"], before["absolute_deadline"]);
    assert_eq!(workshop.status(&first).await, update);
    assert_eq!(workshop.status(&second).await, other);
}

#[tokio::test]
async fn a_new_server_recognizes_the_same_personal_cookie_without_renewing_it() {
    let mut workshop = Workshop::start().await;
    let remembered = workshop.issue(Mode::Personal, Duration::hours(1)).await;
    let before = workshop.status(&remembered).await;
    assert_eq!(before["mode"], "personal");
    assert_eq!(before["idle_deadline"], Value::Null);
    workshop.server.abort();
    (workshop.url, workshop.server) = serve(app_state(&workshop.host.pool)).await;
    assert_eq!(workshop.status(&remembered).await, before);
    let refused = workshop.extend(&remembered).send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(workshop.status(&remembered).await, before);
}

#[tokio::test]
async fn renewal_requires_same_origin_and_a_single_explicit_action_header() {
    let workshop = Workshop::start().await;
    let shared = workshop.issue(Mode::Shared, Duration::minutes(2)).await;
    let before = workshop.status(&shared).await;
    let request = || workshop.request(Method::POST, RENEW, &shared);
    for attempt in [
        request().header(ACTION_HEADER, EXTEND),
        request().header(header::ORIGIN, ORIGIN),
        request()
            .header(header::ORIGIN, "http://localhost:64001")
            .header(ACTION_HEADER, EXTEND),
        workshop.extend(&shared).header(ACTION_HEADER, EXTEND),
    ] {
        assert_eq!(
            attempt.send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(workshop.status(&shared).await, before);
}

#[tokio::test]
async fn stale_cookies_cannot_restore_access_or_extend_a_session() {
    let workshop = Workshop::start().await;
    let expired = workshop.issue(Mode::Shared, Duration::minutes(16)).await;
    let remembered = workshop.issue(Mode::Personal, Duration::days(15)).await;
    let revoked = workshop.issue(Mode::Shared, Duration::minutes(1)).await;
    let signed_out = workshop
        .request(Method::POST, "/logout", &revoked)
        .header(header::ORIGIN, ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
    for issued in [&expired, &remembered, &revoked] {
        for path in [ROUTE, "/api/session/permissions", "/api/session/profile"] {
            let reply = workshop
                .request(Method::GET, path, issued)
                .send()
                .await
                .unwrap();
            assert_eq!(reply.status(), StatusCode::UNAUTHORIZED, "{path}");
            assert!(!reply.headers().contains_key(header::SET_COOKIE));
        }
        assert_eq!(
            workshop.extend(issued).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
}

#[tokio::test]
async fn simultaneous_renewals_serialize_without_changing_the_absolute_deadline() {
    let workshop = Workshop::start().await;
    let shared = workshop.issue(Mode::Shared, Duration::minutes(5)).await;
    let before = workshop.status(&shared).await;
    let (a, b) = tokio::join!(
        workshop.extend(&shared).send(),
        workshop.extend(&shared).send()
    );
    for response in [a, b] {
        let update = window(response.unwrap()).await;
        assert_eq!(update["absolute_deadline"], before["absolute_deadline"]);
        assert!(idle(&update) > idle(&before));
    }
}

#[tokio::test]
async fn the_same_live_record_is_refused_after_its_credential_disappears() {
    let workshop = Workshop::start().await;
    let shared = workshop.issue(Mode::Shared, Duration::minutes(5)).await;
    let remove = Query::delete()
        .from_table("passkeys")
        .and_where(Expr::col("id").eq(PASSKEY))
        .take();
    query_pool!(&workshop.host.pool, remove, query_with, execute).unwrap();
    assert_eq!(
        workshop.extend(&shared).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn storage_outage_is_not_reported_as_a_successful_renewal_or_sign_out() {
    let workshop = Workshop::start().await;
    let shared = workshop.issue(Mode::Shared, Duration::minutes(1)).await;
    match &workshop.host.pool {
        Pool::Postgres(pool) => pool.close().await,
        Pool::Sqlite(pool) => pool.close().await,
    }
    let read = workshop
        .request(Method::GET, ROUTE, &shared)
        .send()
        .await
        .unwrap();
    let write = workshop.extend(&shared).send().await.unwrap();
    let logout = workshop
        .request(Method::POST, "/logout", &shared)
        .header(header::ORIGIN, ORIGIN)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    let list = workshop
        .request(Method::GET, "/api/session/browsers", &shared)
        .send()
        .await
        .unwrap();
    for response in [read, write, logout, list] {
        assert!(response.status().is_server_error());
        assert!(!response.headers().contains_key(header::SET_COOKIE));
    }
}

#[tokio::test]
async fn sign_out_confirmation_revokes_only_the_current_browser_after_origin_verification() {
    let workshop = Workshop::start().await;
    let leaving = workshop.issue(Mode::Personal, Duration::zero()).await;
    let other = workshop.issue(Mode::Personal, Duration::zero()).await;
    let sign_out = |origin| {
        workshop
            .request(Method::POST, "/logout", &leaving)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, origin)
    };
    let refused = sign_out("https://other.invalid").send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert!(!refused.headers().contains_key(header::SET_COOKIE));
    workshop.status(&leaving).await;

    let confirmed = sign_out(ORIGIN).send().await.unwrap();
    assert_eq!(confirmed.status(), StatusCode::NO_CONTENT);
    assert!(!confirmed.headers().contains_key(header::LOCATION));
    assert_eq!(
        confirmed.headers()[header::SET_COOKIE],
        crate::cookie_headers::clear_session(ORIGIN)
    );
    let previous = workshop
        .request(Method::GET, ROUTE, &leaving)
        .send()
        .await
        .unwrap();
    assert_eq!(previous.status(), StatusCode::UNAUTHORIZED);
    workshop.status(&other).await;
}
