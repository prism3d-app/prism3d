mod authority;

use chrono::Duration;
use http::HeaderMap;

use super::super::enrollment::count;
use super::*;
use crate::hosted_approval::enrollment::tests::authenticator;

const KEY: u8 = 17;
const OTHER: u8 = 18;

#[test]
fn debug_output_excludes_the_ceremony_and_credential() {
    let proof: crate::hosted_approval::linking::Assertion =
        serde_json::from_value(json!({"ceremony": "private", "credential": {"id":"private"}}))
            .unwrap();
    assert_eq!(format!("{proof:?}"), "Assertion { .. }");
}

async fn add_key(site: &Site, profile: Uuid, seed: u8) -> Uuid {
    let party = sign_in::relying_party(&site.host).unwrap();
    let (options, registration) =
        sign_in::registration_options(&party, profile, "Local member", None).unwrap();
    let credential = authenticator::register(&options, HOME_ORIGIN, seed);
    let key = party
        .finish_passkey_registration(&credential, &registration)
        .unwrap();
    let mut tx = site.host.pool.begin().await.unwrap();
    let id = sign_in::add_passkey(&mut tx, profile, &key, "Local passkey")
        .await
        .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn browser(site: &Site, profile: Uuid, key: Uuid, mode: Mode) -> HeaderMap {
    let mut tx = site.host.pool.begin().await.unwrap();
    let now = Utc::now();
    let issued = browser_sessions::issue(
        &mut tx,
        Proof {
            installation_id: installation_id(&site.host.session_key),
            profile_id: profile,
            access_version: 0,
            direct_proof_at: Some(now - Duration::minutes(6)),
            way: Way::Passkey(key),
        },
        mode,
        now,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut headers = HeaderMap::new();
    let cookie = format!("prism3d_session={}", issued.secret.to_cookie());
    headers.insert(header::COOKIE, cookie.parse().unwrap());
    headers
}

async fn stale(site: &Site) -> HeaderMap {
    let profile = Uuid::new_v4();
    add_profile(&site.host.pool, profile, "admin").await;
    let key = add_key(site, profile, KEY).await;
    browser(site, profile, key, Mode::Personal).await
}

fn intent() -> Value {
    json!({"provider":"github","tab_proof":tab(9)})
}

async fn answer(site: &Site, owner: &HeaderMap, key: u8, counter: u32) -> Value {
    let response = site
        .link_post("options", intent())
        .headers(owner.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let options: Value = response.json().await.unwrap();
    let request = &options["publicKey"];
    assert_eq!(request["rpId"], "home.workshop.invalid");
    assert_eq!(request["userVerification"], "required");
    assert!(
        request["allowCredentials"]
            .as_array()
            .unwrap()
            .contains(&json!({"type":"public-key","id":URL_SAFE_NO_PAD.encode([KEY; 16])}))
    );
    let credential = authenticator::assertion(&options, HOME_ORIGIN, key, counter);
    let mut start = intent();
    start["proof"] = json!({"ceremony":options["ceremony"],"credential":credential});
    start
}

fn start(site: &Site, owner: &HeaderMap, body: Value) -> reqwest::RequestBuilder {
    site.link_post("start", body).headers(owner.clone())
}

async fn refused(request: reqwest::RequestBuilder) {
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "local_proof"
    );
}

async fn begin(site: &Site, owner: &HeaderMap, body: Value) -> Attempt {
    let response = start(site, owner, body).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(
        response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .count(),
        1
    );
    Attempt::started(response, tab(9)).await
}

async fn link(site: &Site, owner: &HeaderMap, running: &Running, fixture: &Fixture) {
    let before = checked_session(&site.host, owner).await.unwrap().unwrap();
    assert_eq!(list(site, owner).await["fresh_local_proof"], false);
    let body = answer(site, owner, KEY, 1).await;
    let attempt = begin(site, owner, body).await;
    confirm(&attempt.link, "github", running, fixture).await;
    let linked = finish(site, &attempt, owner).await;
    let after = list(site, owner).await;
    assert_eq!(after["fresh_local_proof"], false);
    assert!(after["links"].as_array().unwrap().contains(&json!({
        "id":linked, "provider":"github"
    })));
    assert_eq!(
        checked_session(&site.host, owner).await.unwrap(),
        Some(before)
    );
    assert_eq!(count(site, "browser_sessions").await, 1);
    refused(start(site, owner, intent())).await;
    refused(site.unlink(linked.as_str().unwrap(), owner)).await;
}

#[tokio::test]
async fn a_stale_passkey_browser_can_link_without_refreshing_its_authority() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    link(&site, &owner, &running, &fixture).await;
    status_only(
        Client::new()
            .post(format!("{}/api/people/device-code", site.url))
            .headers(owner),
        StatusCode::FORBIDDEN,
    )
    .await;
}

#[tokio::test]
async fn a_remembered_provider_browser_can_link_only_with_its_own_local_passkey() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let profile = linked(&site, 2, "user", "google", &running, &fixture).await;
    let attempt = site
        .begin(
            tab(8),
            json!({"provider":"google","tab_proof":tab(8),"remember":true}),
        )
        .await;
    confirm(&attempt.link, "google", &running, &fixture).await;
    let response = attempt
        .post(&site, "poll", &attempt.tab)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let owner = session_headers(&response);
    refused(site.link_post("options", intent()).headers(owner.clone())).await;
    add_key(&site, profile, KEY).await;
    link(&site, &owner, &running, &fixture).await;
}

#[tokio::test]
async fn a_settings_tab_cannot_silently_switch_accounts() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let fresh = local_passkey_session(&site.host).await;
    let owner = stale(&site).await;
    let body = answer(&site, &owner, KEY, 1).await;
    let wrong = |request: reqwest::RequestBuilder| {
        request.header("X-Filament-If-Profile", Uuid::nil().to_string())
    };
    status_only(
        wrong(site.link_list().headers(fresh.clone())),
        StatusCode::FORBIDDEN,
    )
    .await;
    refused(wrong(
        site.link_post("options", intent()).headers(owner.clone()),
    ))
    .await;
    refused(wrong(start(&site, &fresh, intent()))).await;
    refused(wrong(start(&site, &owner, body))).await;
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 0);
}

#[tokio::test]
async fn options_require_a_remembered_owner_and_explicit_same_origin_action() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let caller = checked_session(&site.host, &owner).await.unwrap().unwrap();
    let Way::Passkey(id) = caller.way else {
        panic!()
    };
    let shared = browser(&site, caller.profile_id, id, Mode::Shared).await;
    refused(site.link_post("options", intent())).await;
    refused(site.link_post("options", intent()).headers(shared)).await;
    let request = || {
        Client::new()
            .post(format!("{}{LINKS}/options", site.url))
            .headers(owner.clone())
            .json(&intent())
    };
    status_only(
        request().header(header::ORIGIN, HOME_ORIGIN),
        StatusCode::FORBIDDEN,
    )
    .await;
    status_only(
        request()
            .header(ACTION, "browser")
            .header(header::ORIGIN, CLUB_ORIGIN),
        StatusCode::FORBIDDEN,
    )
    .await;
}

#[tokio::test]
async fn one_ceremony_is_bound_to_the_browser_tab_and_provider_even_on_refusal() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let caller = checked_session(&site.host, &owner).await.unwrap().unwrap();
    let Way::Passkey(id) = caller.way else {
        panic!()
    };
    let other = browser(&site, caller.profile_id, id, Mode::Personal).await;
    let body = answer(&site, &owner, KEY, 0).await;
    refused(start(&site, &other, body.clone())).await;
    refused(start(&site, &owner, body)).await;
    for (field, value) in [("provider", json!("google")), ("tab_proof", json!(tab(3)))] {
        let mut body = answer(&site, &owner, KEY, 0).await;
        body[field] = value;
        refused(start(&site, &owner, body)).await;
    }
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 0);
}

#[tokio::test]
async fn another_members_key_and_a_signature_for_a_different_challenge_are_refused() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let other = Uuid::new_v4();
    add_profile(&site.host.pool, other, "user").await;
    add_key(&site, other, OTHER).await;
    let wrong = answer(&site, &owner, OTHER, 1).await;
    refused(start(&site, &owner, wrong)).await;
    let mut first = answer(&site, &owner, KEY, 1).await;
    let second = answer(&site, &owner, KEY, 1).await;
    first["proof"]["credential"] = second["proof"]["credential"].clone();
    refused(start(&site, &owner, first)).await;
    let mut malformed = answer(&site, &owner, KEY, 1).await;
    malformed["proof"]["credential"] = json!({"id":"invalid"});
    refused(start(&site, &owner, malformed)).await;
    let mut wrong_handle = answer(&site, &owner, KEY, 1).await;
    wrong_handle["proof"]["credential"]["response"]["userHandle"] =
        json!(URL_SAFE_NO_PAD.encode(other.as_bytes()));
    refused(start(&site, &owner, wrong_handle)).await;
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 0);
}

#[tokio::test]
async fn invalid_or_oversized_requests_never_echo_the_submitted_proof() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let mut body = answer(&site, &owner, KEY, 1).await;
    status_only(
        site.link_post("options", body.clone())
            .headers(owner.clone()),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    body["proof"]["ceremony"] = json!("x".repeat(32 * 1024));
    status_only(start(&site, &owner, body), StatusCode::PAYLOAD_TOO_LARGE).await;
}

#[tokio::test]
async fn an_expired_local_challenge_cannot_start_an_online_approval() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let mut expired = answer(&site, &owner, KEY, 1).await;
    expired["proof"]["ceremony"] = json!(crate::cookie::expire_brief(
        &site.host.session_key,
        expired["proof"]["ceremony"].as_str().unwrap(),
    ));
    refused(start(&site, &owner, expired)).await;
    let mut missing = intent();
    missing["proof"] = json!({"ceremony":"opaque"});
    refused(start(&site, &owner, missing)).await;
    let mut null = intent();
    null["proof"] = Value::Null;
    let fresh = local_passkey_session(&site.host).await;
    refused(start(&site, &fresh, null)).await;
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 0);
}

#[tokio::test]
async fn a_synced_key_with_no_counter_cannot_reuse_a_ceremony_after_restart() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let body = answer(&site, &owner, KEY, 0).await;
    begin(&site, &owner, body.clone()).await;
    site.listener.abort();
    sign_in::prepare(&site.host.pool, &site.host.providers)
        .await
        .unwrap();
    let app = sign_in::hosted_fixture_routes(site.host.clone(), running.server.client());
    let (url, listener) = serve(app).await;
    refused(
        Client::new()
            .post(format!("{url}{LINKS}/start"))
            .header(ACTION, "browser")
            .header(header::ORIGIN, HOME_ORIGIN)
            .headers(owner)
            .json(&body),
    )
    .await;
    listener.abort();
    assert_eq!(count(&site, "login_attempts").await, 1);
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 1);
}

#[tokio::test]
async fn a_new_challenge_still_checks_the_latest_committed_counter() {
    let (_fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let owner = stale(&site).await;
    let slow = answer(&site, &owner, KEY, 1).await;
    let faster = answer(&site, &owner, KEY, 2).await;
    begin(&site, &owner, faster).await;
    refused(start(&site, &owner, slow)).await;
    let next = answer(&site, &owner, KEY, 3).await;
    begin(&site, &owner, next).await;
    assert_eq!(count(&site, "hosted_approval_outcomes").await, 2);
}
