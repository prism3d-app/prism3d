use super::*;
use serde_json::json;

const INVITE: &str = "/login/invite";
const CREATE: &str = "/api/people/invites";

async fn initialized() -> (Workshop, Issued) {
    let mut workshop = Workshop::start().await;
    let promote = Query::update()
        .table("profiles")
        .value("workshop_role", "admin")
        .take();
    query_pool!(&workshop.host.pool, promote, query_with, execute).unwrap();
    workshop.server.abort();
    workshop.host.login_index = Some("<div id=\"root\"></div>".into());
    (workshop.url, workshop.server) = serve(workshop.host.clone()).await;
    let admin = workshop.issue(Mode::Personal, Duration::zero()).await;
    (workshop, admin)
}

async fn invite(workshop: &Workshop, admin: &Issued) -> Value {
    let reply = workshop
        .request(Method::POST, CREATE, admin)
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), StatusCode::CREATED);
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "private, no-store");
    reply.json().await.unwrap()
}

async fn preview(workshop: &Workshop, code: &Value) -> Response {
    workshop
        .client
        .post(format!("{}{INVITE}", workshop.url))
        .header(header::ORIGIN, ORIGIN)
        .json(&json!({"code":code}))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn preview_does_not_spend_an_invite_or_redirect_a_signed_in_browser() {
    let (workshop, admin) = initialized().await;
    let invitation = invite(&workshop, &admin).await;
    let code = &invitation["code"];
    let link = url::Url::parse(invitation["link"].as_str().unwrap()).unwrap();
    assert_eq!(link.origin().ascii_serialization(), ORIGIN);
    assert_eq!(link.path(), INVITE);
    assert_eq!(link.query(), None);
    assert_eq!(link.fragment(), code.as_str());
    let page = workshop
        .request(Method::GET, INVITE, &admin)
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert!(!page.headers().contains_key(header::SET_COOKIE));
    assert!(!page.text().await.unwrap().contains(code.as_str().unwrap())); // allow-text-assert: invitation absent from HTML
    let signed = workshop
        .request(Method::POST, INVITE, &admin)
        .header(header::ORIGIN, ORIGIN)
        .json(&json!({"code":code}))
        .send()
        .await
        .unwrap();
    assert_eq!(signed.status(), StatusCode::OK);
    assert_eq!(
        signed.json::<Value>().await.unwrap(),
        json!({"status":"signed_in","name":"Fixture user"})
    );
    for _ in 0..2 {
        let ready = preview(&workshop, code).await;
        assert_eq!(ready.status(), StatusCode::OK);
        assert_eq!(ready.headers()[header::CACHE_CONTROL], "private, no-store");
        assert!(!ready.headers().contains_key(header::SET_COOKIE));
        assert_eq!(
            ready.json::<Value>().await.unwrap(),
            json!({"status":"ready"})
        );
    }
    let list = workshop
        .request(Method::GET, "/api/people", &admin)
        .send()
        .await
        .unwrap();
    let roster: Value = list.json().await.unwrap();
    assert_eq!(roster["people"].as_array().unwrap().len(), 1);
    assert_eq!(roster["invites"][0]["id"], invitation["id"]);
    assert!(roster["invites"][0].get("code").is_none());
    assert!(roster["invites"][0].get("link").is_none());
}

#[tokio::test]
async fn preview_checks_origin_expiry_purpose_and_withdrawal_without_revealing_people() {
    let (workshop, admin) = initialized().await;
    let invitation = invite(&workshop, &admin).await;
    let code = &invitation["code"];
    let other = workshop
        .client
        .post(format!("{}{INVITE}", workshop.url))
        .header(header::ORIGIN, "https://other.invalid")
        .json(&json!({"code":code}))
        .send()
        .await
        .unwrap();
    assert_eq!(other.status(), StatusCode::FORBIDDEN);
    let device = workshop
        .request(Method::POST, "/api/people/device-code", &admin)
        .send()
        .await
        .unwrap();
    assert_eq!(device.status(), StatusCode::CREATED);
    let device: Value = device.json().await.unwrap();
    let expire = Query::update()
        .table("join_codes")
        .value("expires_at", Utc::now() - Duration::seconds(1))
        .and_where(Expr::col("kind").eq("invite"))
        .take();
    query_pool!(&workshop.host.pool, expire, query_with, execute).unwrap();
    let expired = preview(&workshop, code).await;
    assert_eq!(expired.status(), StatusCode::CONFLICT);
    assert_eq!(
        expired.json::<Value>().await.unwrap(),
        json!({"code":"invite_expired"})
    );
    let withdrawn = invite(&workshop, &admin).await;
    let path = format!("{CREATE}/{}", withdrawn["id"].as_str().unwrap());
    assert_eq!(
        workshop
            .request(Method::DELETE, &path, &admin)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    for invalid in [&withdrawn["code"], &device["code"], &json!("unknown")] {
        let denied = preview(&workshop, invalid).await;
        assert_eq!(denied.status(), StatusCode::CONFLICT);
        assert_eq!(
            denied.json::<Value>().await.unwrap(),
            json!({"code":"invite_unavailable"})
        );
    }
}
