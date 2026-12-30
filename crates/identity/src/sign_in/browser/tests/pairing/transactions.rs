//! Race and rollback at the HTTP completion boundary. The synthetic browser
//! holds its own proofs so we can replay a lost response without a cookie jar.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;

use super::*;

fn remember_secure_cookies(headers: &HeaderMap, cookies: &mut Vec<String>, id: Uuid) {
    let mut names = Vec::new();
    for value in headers.get_all(header::SET_COOKIE) {
        let mut parts = value.to_str().unwrap().split("; ");
        let cookie = parts.next().unwrap();
        let (name, _) = cookie.split_once('=').unwrap();
        names.push(name);
        let mut flags: Vec<_> = parts.collect();
        flags.sort_unstable();
        assert_eq!(
            flags,
            [
                "HttpOnly",
                "Max-Age=300",
                "Path=/",
                "SameSite=Strict",
                "Secure"
            ]
        );
        cookies.retain(|old| old.split_once('=').unwrap().0 != name);
        cookies.push(cookie.to_owned());
    }
    let request_cookie = format!("__Host-prism3d_pairing_{}", id.simple());
    names.sort_unstable();
    assert_eq!(
        names,
        [request_cookie.as_str(), "__Host-prism3d_pairing_starts"]
    );
}

#[tokio::test]
async fn https_starts_keep_separate_host_only_proofs_but_share_the_browser_limit() {
    let mut world = Workshop::start().await;
    world.server.abort();
    world.host.public_url = "https://workshop.invalid:443".into();
    (world.url, world.server) = serve(world.host.clone()).await;
    let mut cookies = Vec::new();
    let mut attempts = Vec::new();
    let post = |action: &str, body: &Value, cookies: &[String]| {
        world
            .client
            .post(format!("{}/login/pairing/{action}", world.url))
            .header(header::ORIGIN, "https://workshop.invalid")
            .header("x-workshop-pairing", "browser")
            .header(header::COOKIE, cookies.join("; "))
            .json(body)
    };
    for tab in 1..=5 {
        let mut body = json!({"purpose":"session","tab_proof":URL_SAFE_NO_PAD.encode([tab;32])});
        let response = post("start", &body, &cookies).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let fields = response.headers().clone();
        let packet: Value = response.json().await.unwrap();
        let id = serde_json::from_value(packet["id"].clone()).unwrap();
        remember_secure_cookies(&fields, &mut cookies, id);
        assert_eq!(packet["origin"], "https://workshop.invalid");
        body["id"] = packet["id"].clone();
        attempts.push(body);
    }
    let extra = json!({"purpose":"passkey","tab_proof":URL_SAFE_NO_PAD.encode([6;32])});
    let refused = post("start", &extra, &cookies).send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(!refused.headers().contains_key(header::SET_COOKIE));
    for attempt in attempts {
        let response = post("status", &attempt, &cookies).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"state":"pending"})
        );
    }
}

struct Approved {
    world: Workshop,
    person: Issued,
    confirmation: Uuid,
    request: Uuid,
    device: Requester,
    cookie: String,
    attempt: Value,
}

impl Approved {
    async fn new(purpose: Purpose) -> Self {
        let world = Workshop::start().await;
        let guest = headers(None);
        let site = Pairing::new(&world.host, &guest).unwrap();
        let device = requester(1, 2);
        let start = site.start(&device, purpose).await.unwrap();
        let (mut key, confirmation) = approving_key(&world).await;
        let person = world.issue(Mode::Personal, Duration::zero()).await;
        let owner = headers(Some(&person));
        let reviewer = Pairing::new(&world.host, &owner).unwrap();
        let review = reviewer.review(&start.code).await.unwrap();
        let assertion = sign(&mut key, &review);
        reviewer.approve(review, assertion).await.unwrap();
        let request = start.id;
        let cookie = format!(
            "prism3d_pairing_{}={}",
            request.simple(),
            URL_SAFE_NO_PAD.encode([1; 32])
        );
        let attempt =
            json!({"id":request,"purpose":purpose,"tab_proof":URL_SAFE_NO_PAD.encode([2;32])});
        Self {
            world,
            person,
            confirmation,
            request,
            device,
            cookie,
            attempt,
        }
    }

    fn post(&self, action: &str, body: &Value) -> reqwest::RequestBuilder {
        self.world
            .client
            .post(format!("{}/login/pairing/{action}", self.world.url))
            .header(header::ORIGIN, ORIGIN)
            .header("x-workshop-pairing", "browser")
            .header(header::COOKIE, &self.cookie)
            .json(body)
    }

    async fn registration(&self) -> (Value, Authenticator) {
        let reply = self.post("options", &self.attempt).send().await.unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        let options: Value = reply.json().await.unwrap();
        let mut key = Authenticator::new(ORIGIN);
        let mut body = self.attempt.clone();
        body["ceremony"] = options["ceremony"].clone();
        body["credential"] = key.create(&options);
        (body, key)
    }

    async fn refused(&self, body: &Value, status: StatusCode) {
        let response = self.post("complete", body).send().await.unwrap();
        assert_eq!(response.status(), status);
        assert!(!response.headers().contains_key(header::SET_COOKIE));
    }

    async fn revoke(&self) {
        let host = &self.world.host;
        let mut tx = host.pool.begin().await.unwrap();
        assert!(
            browser_sessions::revoke(
                &mut tx,
                installation_id(&host.session_key),
                PROFILE,
                self.person.record.id,
                Utc::now()
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
}

#[tokio::test]
async fn ambiguous_session_cookies_cannot_replace_a_signed_in_browser() {
    let pair = Approved::new(Purpose::Session).await;
    let previous = pair.person.secret.to_cookie();
    let response = pair
        .post("complete", &pair.attempt)
        .header(
            header::COOKIE,
            format!("prism3d_session={previous}; prism3d_session=other"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    let guest = headers(None);
    let site = Pairing::new(&pair.world.host, &guest).unwrap();
    assert_eq!(
        site.status(&pair.device, pair.request, Purpose::Session)
            .await
            .unwrap(),
        State::Approved
    );
}

#[tokio::test]
async fn registration_cannot_switch_ceremonies_or_tabs_after_options() {
    let pair = Approved::new(Purpose::Passkey).await;
    let (mut body, key) = pair.registration().await;
    body["tab_proof"] = json!(URL_SAFE_NO_PAD.encode([9; 32]));
    pair.refused(&body, StatusCode::FORBIDDEN).await;
    body["tab_proof"] = pair.attempt["tab_proof"].clone();
    let (other, _) = pair.registration().await;
    body["ceremony"] = other["ceremony"].clone();
    pair.refused(&body, StatusCode::FORBIDDEN).await;
    assert!(
        crate::sign_in::stored_passkey(&pair.world.host.pool, &key.credential_id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn an_existing_credential_cannot_be_enrolled_again_or_spend_the_approval() {
    let pair = Approved::new(Purpose::Passkey).await;
    let reply = pair.post("options", &pair.attempt).send().await.unwrap();
    let options: Value = reply.json().await.unwrap();
    let mut duplicate = Authenticator::new(ORIGIN);
    duplicate.credential_id = PASSKEY.as_bytes().to_vec();
    let mut body = pair.attempt.clone();
    body["credential"] = duplicate.create(&options);
    body["ceremony"] = options["ceremony"].clone();
    pair.refused(&body, StatusCode::FORBIDDEN).await;
    // A different profile's credential isn't in the exclusion list. It
    // can also arrive after options, so the final write must reject it.
    let (competing, key) = pair.registration().await;
    let other = Uuid::new_v4();
    let id = Uuid::from_slice(&key.credential_id).unwrap();
    save_person(&pair.world.host.pool, other, id).await;
    pair.refused(&competing, StatusCode::FORBIDDEN).await;
    let select = Query::select()
        .column("profile_id")
        .from("passkeys")
        .and_where(Expr::col("credential_id").eq(key.credential_id))
        .take();
    let owners: Vec<Uuid> =
        query_pool!(&pair.world.host.pool, select, query_scalar_with, fetch_all).unwrap();
    assert_eq!(owners, [other]);
    let guest = headers(None);
    let site = Pairing::new(&pair.world.host, &guest).unwrap();
    assert_eq!(
        site.status(&pair.device, pair.request, Purpose::Passkey)
            .await
            .unwrap(),
        State::Approved
    );
}

#[tokio::test]
async fn options_cannot_bypass_the_request_read_budget() {
    let pair = Approved::new(Purpose::Passkey).await;
    let guest = headers(None);
    let site = Pairing::new(&pair.world.host, &guest).unwrap();
    for _ in 0..90 {
        site.status(&pair.device, pair.request, Purpose::Passkey)
            .await
            .unwrap();
    }
    let reply = pair.post("options", &pair.attempt).send().await.unwrap();
    assert_eq!(reply.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(!reply.headers().contains_key(header::SET_COOKIE));
    site.cancel(&pair.device, pair.request, Purpose::Passkey)
        .await
        .unwrap();
}

#[tokio::test]
async fn sign_out_after_options_prevents_adding_the_new_passkey() {
    let pair = Approved::new(Purpose::Passkey).await;
    let (body, key) = pair.registration().await;
    pair.revoke().await;
    pair.refused(&body, StatusCode::GONE).await;
    assert!(
        crate::sign_in::stored_passkey(&pair.world.host.pool, &key.credential_id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn changed_approving_authority_cannot_issue_a_shared_session() {
    for change in ["grant", "sign-in method", "confirmation key", "session"] {
        let pair = Approved::new(Purpose::Session).await;
        let pool = &pair.world.host.pool;
        match change {
            "grant" => revise_grant(pool).await,
            "sign-in method" => remove_key(pool, PASSKEY).await,
            "confirmation key" => remove_key(pool, pair.confirmation).await,
            _ => pair.revoke().await,
        }
        pair.refused(&pair.attempt, StatusCode::GONE).await;
    }
}

async fn assert_enrollment_session(world: &Workshop, response: &Response, key: &Authenticator) {
    let stored = crate::sign_in::stored_passkey(&world.host.pool, &key.credential_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.profile, PROFILE);

    let field = response.headers()[header::SET_COOKIE].to_str().unwrap();
    let cookie = field.split(';').next().unwrap();
    let (name, value) = cookie.split_once('=').unwrap();
    assert_eq!(name, "prism3d_session");
    let secret = browser_sessions::Secret::from_cookie(value).unwrap();
    let record = browser_sessions::current(
        (&world.host.pool).into(),
        installation_id(&world.host.session_key),
        &secret,
        Utc::now(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(record.profile_id, PROFILE);
    assert_eq!(record.mode, Mode::Personal);
    assert_eq!(record.way, Way::Passkey(stored.id));
    assert!(record.direct_proof_at.is_some());
}

#[tokio::test]
async fn a_failed_session_insert_rolls_back_the_passkey_and_the_consumption() {
    let pair = Approved::new(Purpose::Passkey).await;
    let pool = &pair.world.host.pool;
    let (body, key) = pair.registration().await;
    // Refuse only the final insert. The approving session must still be readable.
    let block = "create unique index one_test_session on browser_sessions (profile_id)";
    let restore = "drop index one_test_session";
    match pool {
        Pool::Sqlite(db) => sqlx::query(block)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
        Pool::Postgres(db) => sqlx::query(block)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
    };
    pair.refused(&body, StatusCode::SERVICE_UNAVAILABLE).await;
    assert!(
        crate::sign_in::stored_passkey(pool, &key.credential_id)
            .await
            .unwrap()
            .is_none()
    );
    let guest = headers(None);
    let site = Pairing::new(&pair.world.host, &guest).unwrap();
    assert_eq!(
        site.status(&pair.device, pair.request, Purpose::Passkey)
            .await
            .unwrap(),
        State::Approved
    );
    match pool {
        Pool::Sqlite(db) => sqlx::query(restore)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
        Pool::Postgres(db) => sqlx::query(restore)
            .execute(db)
            .await
            .unwrap()
            .rows_affected(),
    };
    let retry = pair.post("complete", &body).send().await.unwrap();
    assert_eq!(retry.status(), StatusCode::NO_CONTENT);
    assert_enrollment_session(&pair.world, &retry, &key).await;
    pair.refused(&body, StatusCode::GONE).await;
}

#[tokio::test]
async fn cancellation_and_shared_redemption_have_only_one_winner() {
    let pair = Approved::new(Purpose::Session).await;
    let (finish, cancel) = tokio::join!(
        pair.post("complete", &pair.attempt).send(),
        pair.post("cancel", &pair.attempt).send(),
    );
    let finish = finish.unwrap();
    let cancel = cancel.unwrap();
    let state = match (finish.status(), cancel.status()) {
        (StatusCode::NO_CONTENT, StatusCode::GONE) => State::Consumed,
        (StatusCode::GONE, StatusCode::NO_CONTENT) => State::Cancelled,
        statuses => panic!("expected one committed outcome: {statuses:?}"),
    };
    assert!(!cancel.headers().contains_key(header::SET_COOKIE));
    assert_eq!(
        finish.headers().contains_key(header::SET_COOKIE),
        state == State::Consumed
    );
    let guest = headers(None);
    let site = Pairing::new(&pair.world.host, &guest).unwrap();
    assert_eq!(
        site.status(&pair.device, pair.request, Purpose::Session)
            .await
            .unwrap(),
        state
    );
    pair.refused(&pair.attempt, StatusCode::GONE).await;
}

#[tokio::test]
async fn two_valid_passkey_prompts_cannot_enroll_two_credentials() {
    let pair = Approved::new(Purpose::Passkey).await;
    let (first, a) = pair.registration().await;
    let (second, b) = pair.registration().await;
    let (one, two) = tokio::join!(
        pair.post("complete", &first).send(),
        pair.post("complete", &second).send(),
    );
    let mut successes = 0;
    for (response, key) in [(one.unwrap(), a), (two.unwrap(), b)] {
        if response.status() == StatusCode::NO_CONTENT {
            successes += 1;
            assert_enrollment_session(&pair.world, &response, &key).await;
        } else {
            assert_eq!(response.status(), StatusCode::GONE);
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            let stored = crate::sign_in::stored_passkey(&pair.world.host.pool, &key.credential_id)
                .await
                .unwrap();
            assert!(stored.is_none());
        }
    }
    assert_eq!(successes, 1);
}
