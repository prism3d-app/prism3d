use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;

use super::*;

const REQUEST: &str = "/login/pairing";
const REVIEW: &str = "/api/session/pairing";

fn post(world: &Workshop, path: &str, body: &Value) -> reqwest::RequestBuilder {
    world
        .client
        .post(format!("{}{path}", world.url))
        .header(header::ORIGIN, ORIGIN)
        .header("x-workshop-pairing", "browser")
        .json(body)
}

struct Browser {
    cookie: String,
    attempt: Value,
    code: Value,
    expires_at: Value,
}

impl Browser {
    async fn start(world: &Workshop) -> Self {
        let tab = URL_SAFE_NO_PAD.encode([1; 32]);
        let started = post(
            world,
            &format!("{REQUEST}/start"),
            &json!({"purpose": "session", "tab_proof": tab}),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(started.status(), StatusCode::CREATED);
        let cookie = cookies(&started);
        let packet: Value = started.json().await.unwrap();
        assert_eq!(packet["purpose"], "session");
        assert_eq!(packet["origin"], ORIGIN);
        assert_qr(&packet);
        Self {
            cookie,
            attempt: json!({"id": packet["id"], "tab_proof": tab, "purpose": "session"}),
            code: packet["code"].clone(),
            expires_at: packet["expires_at"].clone(),
        }
    }

    fn request(&self, world: &Workshop, action: &str) -> reqwest::RequestBuilder {
        post(world, &format!("{REQUEST}/{action}"), &self.attempt)
            .header(header::COOKIE, &self.cookie)
    }

    async fn assert_state(&self, world: &Workshop, state: &str) {
        let status = self.request(world, "status").send().await.unwrap();
        assert_eq!(status.status(), StatusCode::OK);
        assert_eq!(
            status.json::<Value>().await.unwrap(),
            json!({"state": state})
        );
    }
}

fn assert_qr(packet: &Value) {
    let qr = &packet["qr"];
    let width = usize::try_from(qr["size"].as_u64().unwrap()).unwrap();
    let path = qr["path"].as_str().unwrap();
    let mut dark = vec![false; width * width];
    for module in path.strip_prefix('M').unwrap().split('M') {
        let (x, rest) = module.split_once(' ').unwrap();
        let x: usize = x.parse().unwrap();
        let y: usize = rest.strip_suffix("h1v1h-1z").unwrap().parse().unwrap();
        assert!((4..width - 4).contains(&x) && (4..width - 4).contains(&y));
        dark[y * width + x] = true;
    }
    let mut image = rqrr::PreparedImage::prepare_from_greyscale(width * 4, width * 4, |x, y| {
        if dark[y / 4 * width + x / 4] { 0 } else { 255 }
    });
    let grids = image.detect_grids();
    assert_eq!(grids.len(), 1);
    let code = packet["code"].as_str().unwrap();
    let expected = format!("{ORIGIN}/settings?view=approve-browser#pairing={code}");
    assert!(grids[0].decode().unwrap().1 == expected);
    assert!(qr["url"] == expected);
    assert!((1..=300_000).contains(&packet["remaining_ms"].as_i64().unwrap()));
}

fn cookies(response: &Response) -> String {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|value| value.to_str().unwrap().split(';').next().unwrap())
        .collect::<Vec<_>>()
        .join("; ")
}

fn personal(
    world: &Workshop,
    action: &str,
    session: &Issued,
    body: &Value,
) -> reqwest::RequestBuilder {
    post(world, &format!("{REVIEW}/{action}"), body).header(
        header::COOKIE,
        headers(Some(session))[header::COOKIE].clone(),
    )
}

async fn review(world: &Workshop, browser: &Browser, owner: &Issued) -> Value {
    let response = personal(world, "review", owner, &json!({"code": browser.code}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let packet: Value = response.json().await.unwrap();
    assert!(packet["code"] == browser.code);
    assert_eq!(packet["purpose"], "session");
    assert_eq!(packet["origin"], ORIGIN);
    assert_eq!(
        serde_json::from_value::<DateTime<Utc>>(packet["expires_at"].clone())
            .unwrap()
            .timestamp_micros(),
        serde_json::from_value::<DateTime<Utc>>(browser.expires_at.clone())
            .unwrap()
            .timestamp_micros()
    );
    packet
}

#[tokio::test]
async fn requester_status_requires_the_origin_browser_and_original_tab() {
    let world = Workshop::start().await;
    let browser = Browser::start(&world).await;
    let path = format!("{REQUEST}/status");
    let altered_tab = |proof: String| {
        let mut attempt = browser.attempt.clone();
        attempt["tab_proof"] = json!(proof);
        post(&world, &path, &attempt).header(header::COOKIE, &browser.cookie)
    };
    for (request, expected) in [
        (
            world
                .client
                .post(format!("{}{path}", world.url))
                .header("x-workshop-pairing", "browser")
                .header(header::COOKIE, &browser.cookie)
                .json(&browser.attempt),
            StatusCode::FORBIDDEN,
        ),
        (
            world
                .client
                .post(format!("{}{path}", world.url))
                .header(header::ORIGIN, ORIGIN)
                .header(header::COOKIE, &browser.cookie)
                .json(&browser.attempt),
            StatusCode::FORBIDDEN,
        ),
        (post(&world, &path, &browser.attempt), StatusCode::FORBIDDEN),
        (altered_tab("invalid".into()), StatusCode::BAD_REQUEST),
        (
            altered_tab(URL_SAFE_NO_PAD.encode([2; 32])),
            StatusCode::GONE,
        ),
    ] {
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), expected);
        assert!(!response.headers().contains_key(header::SET_COOKIE));
    }
    browser.assert_state(&world, "pending").await;
}

#[tokio::test]
async fn only_the_personal_session_that_opened_a_review_can_deny_it() {
    let world = Workshop::start().await;
    let browser = Browser::start(&world).await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let same_person = world.issue(Mode::Personal, Duration::zero()).await;
    let packet = review(&world, &browser, &owner).await;
    let decision = json!({"review": packet["review"]});
    let wrong_browser = personal(&world, "deny", &same_person, &decision)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_browser.status(), StatusCode::FORBIDDEN);
    browser.assert_state(&world, "pending").await;
    let denied = personal(&world, "deny", &owner, &decision)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::NO_CONTENT);
    browser.assert_state(&world, "denied").await;
    let replay = personal(&world, "deny", &owner, &decision)
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::GONE);
    let refused = browser.request(&world, "complete").send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::GONE);
    assert!(!refused.headers().contains_key(header::SET_COOKIE));
}

#[tokio::test]
async fn a_refused_assertion_spends_its_review_without_approving_the_request() {
    let world = Workshop::start().await;
    let browser = Browser::start(&world).await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let (mut key, confirmation) = approving_key(&world).await;
    let first = review(&world, &browser, &owner).await;
    let second = review(&world, &browser, &owner).await;
    let body = json!({"review": first["review"], "credential": key.get(&second["options"])});
    let refused = personal(&world, "approve", &owner, &body)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(key_usage(&world.host.pool, confirmation).await, (1, false));
    let corrected = json!({"review": first["review"], "credential": key.get(&first["options"])});
    let replay = personal(&world, "approve", &owner, &corrected)
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::GONE);
    browser.assert_state(&world, "pending").await;
}

#[tokio::test]
async fn approved_http_completion_issues_a_shared_session_that_cannot_review() {
    let world = Workshop::start().await;
    let browser = Browser::start(&world).await;
    let owner = world.issue(Mode::Personal, Duration::zero()).await;
    let (mut key, confirmation) = approving_key(&world).await;
    let lookup = json!({"code": browser.code});
    let anonymous = post(&world, &format!("{REVIEW}/review"), &lookup)
        .send()
        .await
        .unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    let packet = review(&world, &browser, &owner).await;
    browser.assert_state(&world, "pending").await;
    let body = json!({"review": packet["review"], "credential": key.get(&packet["options"])});
    let approved = personal(&world, "approve", &owner, &body)
        .send()
        .await
        .unwrap();
    assert_eq!(approved.status(), StatusCode::NO_CONTENT);
    assert!(!approved.headers().contains_key(header::SET_COOKIE));
    browser.assert_state(&world, "approved").await;

    assert_signed_in_conflict(&world, &browser, &owner).await;
    let complete = browser.request(&world, "complete").send().await.unwrap();
    assert_eq!(complete.status(), StatusCode::NO_CONTENT);
    let cookie = shared_session_cookie(&complete);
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
    assert_eq!(record.mode, Mode::Shared);
    assert_eq!(record.way, Way::Passkey(confirmation));
    assert_eq!(record.direct_proof_at, None);

    let refused = post(&world, &format!("{REVIEW}/review"), &lookup)
        .header(header::COOKIE, cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    browser.assert_state(&world, "consumed").await;
}

fn shared_session_cookie(response: &Response) -> &str {
    let mut cookies = response.headers().get_all(header::SET_COOKIE).iter();
    let field = cookies.next().unwrap().to_str().unwrap();
    assert!(cookies.next().is_none());
    let mut parts = field.split("; ");
    let cookie = parts.next().unwrap();
    let mut attributes: Vec<_> = parts.collect();
    attributes.sort_unstable();
    // No Max-Age or Expires: this session is not remembered.
    assert_eq!(attributes, ["HttpOnly", "Path=/", "SameSite=Lax"]);
    cookie
}

async fn assert_signed_in_conflict(world: &Workshop, browser: &Browser, owner: &Issued) {
    let owner_headers = headers(Some(owner));
    let owner_cookie = owner_headers[header::COOKIE].to_str().unwrap();
    let response = post(world, &format!("{REQUEST}/complete"), &browser.attempt)
        .header(
            header::COOKIE,
            format!("{}; {owner_cookie}", browser.cookie),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    assert_eq!(response.json::<Value>().await.unwrap()["code"], "signed_in");
}
