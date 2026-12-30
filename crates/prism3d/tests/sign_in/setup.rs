//! A verified configured provider still owes a local passkey on first setup.
use super::*;
use passkey_support::Authenticator;
use reqwest::{Response, StatusCode};

const OPTIONS: &str = "/login/passkey/setup/options";
const COMPLETE: &str = "/login/passkey/setup";

pub(super) struct Pending {
    id: Uuid,
    proof: String,
}

pub(super) async fn unclaimed(db: &Database) {
    let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "select (select count(*) from profiles), (select count(*) from passkeys),
                (select count(*) from profile_sign_ins), (select count(*) from browser_sessions),
                (select count(*) from join_codes where kind='setup')",
    )
    .fetch_one(&db.host_pool)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0, 0, 1));
}

impl Pending {
    pub(super) fn from_callback(app: &App, callback: &Response) -> Self {
        assert_eq!(callback.status(), 303);
        let destination = url::Url::parse(&app.url)
            .unwrap()
            .join(&location(callback))
            .unwrap();
        assert_eq!(destination.path(), "/login");
        let params: std::collections::HashMap<_, _> = destination.query_pairs().collect();
        assert_eq!(params.len(), 2);
        assert_eq!(params["next"], "/settings");
        let id = params["setup"].parse().unwrap();
        let proof = header_cookie(callback.headers(), "prism3d_setup");
        assert_eq!(callback.headers().get_all("set-cookie").iter().count(), 1);
        let (_, _, attrs) = set_cookie(callback.headers()["set-cookie"].to_str().unwrap());
        assert_eq!(
            attrs,
            [
                "HttpOnly",
                "SameSite=Strict",
                "Path=/login/passkey/setup",
                "Max-Age=300"
            ]
        );
        Self { id, proof }
    }

    async fn start(app: &App, provider: Uuid, code: &str) -> Self {
        let started = join(app, provider, code, "Ada").await;
        Self::from_callback(app, &finish(app, &started).await)
    }

    async fn challenge(&self, app: &App, key: &mut Authenticator) -> (String, Value) {
        let options = post(app, OPTIONS, &self.proof, &json!({"setup": self.id})).await;
        assert_eq!(options.status(), 200);
        let ceremony = header_cookie(options.headers(), "prism3d_passkey");
        let choices = options.json().await.unwrap();
        (ceremony, json!({"credential": key.create(&choices)}))
    }

    async fn complete(&self, app: &App, ceremony: &str, body: &Value) -> Response {
        post(app, COMPLETE, &format!("{}; {ceremony}", self.proof), body).await
    }

    pub(super) async fn register(&self, app: &App, key: &mut Authenticator) -> Response {
        let (ceremony, body) = self.challenge(app, key).await;
        self.complete(app, &ceremony, &body).await
    }
}

async fn post(app: &App, path: &str, cookie: &str, body: &Value) -> Response {
    common::client()
        .post(format!("{}{path}", app.url))
        .header("origin", &app.state.public_url)
        .header("cookie", cookie)
        .json(body)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn sign_in_never_offers_setup_after_provider_enrollment_or_a_failed_state_read() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let code = passkey_support::setup_code(&db).await;
    let pending = Pending::start(&app, provider, &code).await;
    let mut key = Authenticator::new(&app.state.public_url);
    assert_eq!(pending.register(&app, &mut key).await.status(), 204);
    let removed = sqlx::query("delete from profiles")
        .execute(&db.host_pool)
        .await
        .unwrap();
    assert_eq!(removed.rows_affected(), 1);
    let choices = format!("{}/api/sign-in", app.url);
    let result = fetch(choices.clone(), None).await;
    assert_eq!(result.status(), 200);
    assert_eq!(result.json::<Value>().await.unwrap()["setup"], false);
    assert_eq!(prism3d::setup_code(&db.host_store()).await.unwrap(), None);
    sqlx::query("delete from workshop_initialization")
        .execute(&db.host_pool)
        .await
        .unwrap();
    for url in [choices, format!("{}/login", app.url)] {
        let failed = fetch(url, None).await;
        assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!failed.headers().contains_key("set-cookie"));
    }
}

#[tokio::test]
async fn setup_requires_a_passkey_origin_before_leaving_for_the_provider() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(
        &db,
        Options {
            bare_address: true,
            ..Options::default()
        },
    )
    .await;
    let code = passkey_support::setup_code(&db).await;
    let refused = join(&app, provider, &code, "Ada").await;
    assert_eq!(location(&refused), "/login?error=address&next=%2Fsettings");
    assert!(!refused.headers().contains_key("set-cookie"));
    unclaimed(&db).await;
}

#[tokio::test]
async fn a_stale_callback_cannot_sign_in_to_the_winners_new_provider_link() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let code = passkey_support::setup_code(&db).await;
    let pending = Pending::start(&app, provider, &code).await;
    let late = join(&app, provider, &code, "Late").await;
    let mut key = Authenticator::new(&app.state.public_url);
    assert_eq!(pending.register(&app, &mut key).await.status(), 204);
    let refused = finish(&app, &late).await;
    assert_eq!(location(&refused), "/login?error=code&next=%2Fsettings");
    assert!(!refused.headers().contains_key("set-cookie"));
}

#[tokio::test]
async fn proof_and_registration_are_bound_to_the_same_setup_even_across_two_tabs() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let code = passkey_support::setup_code(&db).await;
    let first = Pending::start(&app, provider, &code).await;
    let other = Pending::start(&app, provider, &code).await;
    for cookie in [
        "",
        &other.proof,
        &format!("{}; {}", first.proof, first.proof),
    ] {
        let result = post(&app, OPTIONS, cookie, &json!({"setup": first.id})).await;
        assert_eq!(result.status(), StatusCode::CONFLICT);
    }
    let wrong = common::client()
        .post(format!("{}{OPTIONS}", app.url))
        .header("cookie", &first.proof)
        .header("origin", "https://other.example")
        .json(&json!({"setup": first.id}))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 403);
    let mut key = Authenticator::new(&app.state.public_url);
    let (ceremony, body) = first.challenge(&app, &mut key).await;
    assert_eq!(other.complete(&app, &ceremony, &body).await.status(), 403);
    unclaimed(&db).await;
    let (a, answer_a) = first.challenge(&app, &mut key).await;
    let (b, answer_b) = other.challenge(&app, &mut key).await;
    let (left, right) = tokio::join!(
        first.complete(&app, &a, &answer_a),
        other.complete(&app, &b, &answer_b)
    );
    let mut statuses = [left.status().as_u16(), right.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [204, 409]);
    let replay = first.complete(&app, &a, &answer_a).await;
    assert_eq!(replay.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        replay.json::<Value>().await.unwrap(),
        json!({"error": "denied"})
    );
    let counts: (i64, i64, i64, i64) = sqlx::query_as(
        "select (select count(*) from profiles where workshop_role='admin'),
                (select count(*) from passkeys), (select count(*) from profile_sign_ins),
                (select count(*) from browser_sessions)",
    )
    .fetch_one(&db.host_pool)
    .await
    .unwrap();
    assert_eq!(counts, (1, 1, 1, 1));
}

#[tokio::test]
async fn rotation_or_failed_session_storage_does_not_leave_a_partial_setup() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let mut key = Authenticator::new(&app.state.public_url);
    let old = Pending::start(&app, provider, &passkey_support::setup_code(&db).await).await;
    let (ceremony, answer) = old.challenge(&app, &mut key).await;
    let code = passkey_support::setup_code(&db).await;
    assert_eq!(old.complete(&app, &ceremony, &answer).await.status(), 409);
    assert_eq!(
        post(&app, OPTIONS, &old.proof, &json!({"setup": old.id}))
            .await
            .status(),
        409
    );
    let pending = Pending::start(&app, provider, &code).await;
    let (ceremony, answer) = pending.challenge(&app, &mut key).await;
    sqlx::query("alter table browser_sessions rename to unavailable")
        .execute(&db.host_pool)
        .await
        .unwrap();
    let failed = pending.complete(&app, &ceremony, &answer).await;
    assert_eq!(failed.status(), 503);
    assert!(!failed.headers().contains_key("set-cookie"));
    sqlx::query("alter table unavailable rename to browser_sessions")
        .execute(&db.host_pool)
        .await
        .unwrap();
    unclaimed(&db).await;
    assert_eq!(pending.register(&app, &mut key).await.status(), 204);
}
