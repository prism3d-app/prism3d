use super::*;
use crate::cookie_headers::{CEREMONY_COOKIE, SESSION_COOKIE};
use serde_json::json;
use test_support::Authenticator;

const ADD: &str = "/login/passkey/add";
const PERMISSIONS: &str = "/api/session/permissions";

fn cookie(response: &Response, name: &str) -> Option<String> {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok()?.split(';').next())
        .find(|field| field.split_once('=').is_some_and(|(key, _)| key == name))
        .map(str::to_owned)
}

async fn issue(world: &Workshop, owner: &Issued, path: &str) -> Value {
    let response = world
        .request(Method::POST, path, owner)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let document: Value = response.json().await.unwrap();
    document["code"].clone()
}

async fn recovery_code(world: &Workshop, owner: &Issued) -> Value {
    issue(
        world,
        owner,
        &format!("/api/people/{PROFILE}/recovery-code"),
    )
    .await
}

fn options(world: &Workshop, code: &Value) -> reqwest::RequestBuilder {
    world
        .client
        .post(format!("{}{ADD}/options", world.url))
        .json(&json!({ "code": code }))
}

struct Enrollment {
    cookie: String,
    body: Value,
    key: Authenticator,
}

impl Enrollment {
    async fn begin(world: &Workshop, code: &Value) -> Self {
        let response = options(world, code).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let cookie = cookie(&response, CEREMONY_COOKIE).unwrap();
        let options: Value = response.json().await.unwrap();
        let mut key = Authenticator::new(ORIGIN);
        let body = json!({ "credential": key.create(&options), "label": "Replacement" });
        Self { cookie, body, key }
    }

    fn finish(&self, world: &Workshop) -> reqwest::RequestBuilder {
        world
            .client
            .post(format!("{}{ADD}", world.url))
            .header(header::ORIGIN, ORIGIN)
            .header(header::COOKIE, &self.cookie)
            .json(&self.body)
    }

    async fn persisted(&self, world: &Workshop) -> bool {
        crate::sign_in::stored_passkey(&world.host.pool, &self.key.credential_id)
            .await
            .unwrap()
            .is_some_and(|stored| stored.profile == PROFILE)
    }
}

async fn original_keys(world: &Workshop) -> Vec<Uuid> {
    let select = Query::select()
        .column("id")
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(PROFILE))
        .take();
    query_pool!(&world.host.pool, select, query_scalar_with, fetch_all).unwrap()
}

async fn execute(pool: &Pool, statement: &'static str) {
    match pool {
        Pool::Sqlite(db) => {
            sqlx::query(statement).execute(db).await.unwrap();
        }
        Pool::Postgres(db) => {
            sqlx::query(statement).execute(db).await.unwrap();
        }
    }
}

#[tokio::test]
async fn a_failed_replacement_preserves_the_old_passkey_session_and_codes() {
    let world = Workshop::start().await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let backup = recovery_code(&world, &owner).await;
    let device = issue(&world, &owner, "/api/people/device-code").await;
    let attempt = Enrollment::begin(&world, &backup).await;
    // Force the replacement insert (after code consumption and passkey removal)
    // to fail on both database engines, without adding a production failpoint.
    let pool = &world.host.pool;
    let unrelated = Uuid::new_v4();
    save_person(pool, Uuid::new_v4(), unrelated).await;
    let rename = Query::update()
        .table("passkeys")
        .value("label", "Replacement")
        .and_where(Expr::col("id").eq(unrelated))
        .take();
    query_pool!(pool, rename, query_with, execute).unwrap();
    execute(
        pool,
        "create unique index test_passkey_label on passkeys(label)",
    )
    .await;

    let refused = attempt.finish(&world).send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(cookie(&refused, SESSION_COOKIE).is_none());
    assert!(!attempt.persisted(&world).await);
    assert_eq!(original_keys(&world).await, [PASSKEY]);
    let existing = world
        .request(Method::GET, PERMISSIONS, &owner)
        .send()
        .await
        .unwrap();
    assert_eq!(existing.status(), StatusCode::OK);
    assert_eq!(
        options(&world, &device).send().await.unwrap().status(),
        StatusCode::OK
    );

    execute(pool, "drop index test_passkey_label").await;
    let retry = Enrollment::begin(&world, &backup).await;
    let reply = retry.finish(&world).send().await.unwrap();
    assert_eq!(reply.status(), StatusCode::NO_CONTENT);
    assert!(retry.persisted(&world).await);
    assert_eq!(
        options(&world, &device).send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn competing_recovery_enrollments_have_one_winner() {
    let world = Workshop::start().await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let backup = recovery_code(&world, &owner).await;
    let a = Enrollment::begin(&world, &backup).await;
    let b = Enrollment::begin(&world, &backup).await;
    let (first, second) = tokio::join!(a.finish(&world).send(), b.finish(&world).send());
    let mut outcomes = [first.unwrap(), second.unwrap()];
    outcomes.sort_by_key(Response::status);
    assert_eq!(outcomes[0].status(), StatusCode::NO_CONTENT);
    assert_eq!(outcomes[1].status(), StatusCode::CONFLICT);
    assert!(cookie(&outcomes[0], SESSION_COOKIE).is_some());
    assert!(cookie(&outcomes[1], SESSION_COOKIE).is_none());
    assert_ne!(a.persisted(&world).await, b.persisted(&world).await);
    assert_eq!(original_keys(&world).await.len(), 1);
    let old = world
        .request(Method::GET, PERMISSIONS, &owner)
        .send()
        .await
        .unwrap();
    assert_eq!(old.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn suspension_after_options_prevents_recovery_from_restoring_access() {
    let world = Workshop::start().await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let backup = recovery_code(&world, &owner).await;
    let pending = Enrollment::begin(&world, &backup).await;
    let pool = &world.host.pool;
    // Model the roster changing after the browser has already received valid
    // options. Leave the code in place to exercise the enrollment-time check.
    let suspend = Query::update()
        .table("profiles")
        .value("suspended", true)
        .and_where(Expr::col("id").eq(PROFILE))
        .take();
    query_pool!(pool, suspend, query_with, execute).unwrap();

    let refused = pending.finish(&world).send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert!(cookie(&refused, SESSION_COOKIE).is_none());
    assert!(!pending.persisted(&world).await);
    assert_eq!(original_keys(&world).await, [PASSKEY]);
    let old = world
        .request(Method::GET, PERMISSIONS, &owner)
        .send()
        .await
        .unwrap();
    assert_eq!(old.status(), StatusCode::UNAUTHORIZED);
}
