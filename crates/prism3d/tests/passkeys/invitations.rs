use super::*;
use reqwest::Method;

const OPTIONS: &str = "/login/passkey/join/options";
const FINISH: &str = "/login/passkey/join";

async fn begin(app: &common::App, invite: &Value) -> (Browser, Value) {
    let mut browser = Browser::new(app);
    let mut key = Authenticator::new(&browser.origin);
    let (status, options) = browser
        .post(OPTIONS, &json!({"code":invite["code"], "name":"Ada"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    (browser, json!({"credential": key.create(&options)}))
}

#[tokio::test]
async fn an_invite_cannot_replace_an_existing_session_even_after_the_prompt_opens() {
    let db = common::database().await;
    let (app, _, admin) = ada_in(&db).await;
    let (_, invite) = call(&app, &admin, Method::POST, "/api/people/invites", None).await;
    let (mut browser, registration) = begin(&app, &invite).await;
    let (name, value) = admin.split_once('=').unwrap();
    browser.cookies.push((name.into(), value.into()));
    let request = json!({"code":invite["code"],"name":"Ada"});
    for (path, body) in [(OPTIONS, request), (FINISH, registration)] {
        assert_eq!(
            browser.post(path, &body).await,
            (StatusCode::CONFLICT, json!({"error":"signed_in"}))
        );
        assert_eq!(browser.session().as_ref(), Some(&admin));
    }
    let (_, list) = call(&app, &admin, Method::GET, "/api/people", None).await;
    assert_eq!(list["people"].as_array().unwrap().len(), 1);
    assert_eq!(list["invites"][0]["id"], invite["id"]);
}

#[tokio::test]
async fn two_recipients_with_the_same_display_name_as_the_admin_can_only_create_one_user() {
    let db = common::database().await;
    let (app, _, admin) = ada_in(&db).await;
    let (_, invite) = call(&app, &admin, Method::POST, "/api/people/invites", None).await;
    let (mut first, a) = begin(&app, &invite).await;
    let (mut second, b) = begin(&app, &invite).await;
    let (left, right) = tokio::join!(first.post(FINISH, &a), second.post(FINISH, &b));
    let mut statuses = [left.0, right.0];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::NO_CONTENT, StatusCode::CONFLICT]);
    let session = first.session().or_else(|| second.session()).unwrap();
    let (status, grant) = call(
        &app,
        &session,
        Method::GET,
        "/api/session/permissions",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(grant["role"], "user");
    let (_, list) = call(&app, &admin, Method::GET, "/api/people", None).await;
    assert_ne!(grant["profile"], list["you"]);
    assert_eq!(list["people"].as_array().unwrap().len(), 2);
    assert_eq!(list["invites"], json!([]));
    let keys: i64 = sqlx::query_scalar("select count(*) from passkeys")
        .fetch_one(&db.host_pool)
        .await
        .unwrap();
    assert_eq!(keys, 2);
}

#[tokio::test]
async fn a_wrong_origin_or_withdrawal_while_creating_a_passkey_cannot_spend_an_invite() {
    let db = common::database().await;
    let (app, _, admin) = ada_in(&db).await;
    let (_, invite) = call(&app, &admin, Method::POST, "/api/people/invites", None).await;
    let mut other = Browser::new(&app);
    other.origin = "https://other.invalid".to_owned();
    let request = json!({"code":invite["code"],"name":"Ada"});
    assert_eq!(
        other.post(OPTIONS, &request).await,
        (StatusCode::FORBIDDEN, json!({"error":"address"}))
    );

    let (mut browser, registration) = begin(&app, &invite).await;
    let path = format!("/api/people/invites/{}", invite["id"].as_str().unwrap());
    assert_eq!(
        call(&app, &admin, Method::DELETE, &path, None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        browser.post(FINISH, &registration).await,
        (StatusCode::CONFLICT, json!({"error":"code"}))
    );
    assert!(browser.session().is_none());
    let (_, list) = call(&app, &admin, Method::GET, "/api/people", None).await;
    assert_eq!(list["people"].as_array().unwrap().len(), 1);
    assert_eq!(list["invites"], json!([]));
}
