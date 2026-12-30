use chrono::Duration;
use sea_query::{Expr, ExprTrait, Func};

use super::*;
use crate::hosted_approval::enrollment::tests::authenticator;
use crate::profiles;

impl Site {
    async fn enroll(&self, purpose: &str, code: &str, seed: u8) -> Attempt {
        let tab = tab(seed);
        self.begin(
            tab.clone(),
            json!({
                "provider":"github", "tab_proof":tab, "remember":false,
                "next":"/projects?from=sign-in",
                "enrollment":{"purpose":purpose,"code":code,"name":"Local member"}
            }),
        )
        .await
    }
}

async fn passkey_options(site: &Site, attempt: &Attempt) -> Value {
    let response = attempt
        .post(site, "poll", &attempt.tab)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers().get(header::SET_COOKIE), None);
    let response: Value = response.json().await.unwrap();
    response["registration"].clone()
}

async fn finish_with_passkey(
    site: &Site,
    attempt: &Attempt,
    options: &Value,
    seed: u8,
) -> Response {
    let credential = authenticator::register(options, &site.host.public_url, seed);
    site.post(
        "complete",
        json!({"id":attempt.id,"tab_proof":attempt.tab,"credential":credential}),
    )
    .header(header::COOKIE, &attempt.browser)
    .send()
    .await
    .unwrap()
}

async fn invite(site: &Site, issuer: Uuid, code: &str) {
    let insert = Query::insert()
        .into_table("join_codes")
        .columns(["id", "code_hash", "kind", "created_by", "expires_at"])
        .values_panic([
            Uuid::new_v4().into(),
            profiles::code_hash(code).into(),
            "invite".into(),
            issuer.into(),
            (Utc::now() + Duration::hours(1)).into(),
        ])
        .take();
    query_pool!(&site.host.pool, insert, query_with, execute).unwrap();
}

pub(super) async fn count(site: &Site, table: &'static str) -> i64 {
    let select = Query::select()
        .expr(Func::count(Expr::val(1)))
        .from(table)
        .take();
    query_pool!(&site.host.pool, select, query_scalar_with, fetch_one).unwrap()
}

#[tokio::test]
async fn github_confirmation_and_a_new_local_passkey_are_both_needed_to_set_up() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let code = profiles::setup_code(&site.host.pool)
        .await
        .unwrap()
        .unwrap();
    let attempt = site.enroll("setup", &code, 17).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let options = passkey_options(&site, &attempt).await;
    assert_eq!(count(&site, "profiles").await, 0);
    let response = finish_with_passkey(&site, &attempt, &options, 22).await;
    assert_eq!(response.status(), StatusCode::OK);
    let select = Query::select().column("id").from("profiles").take();
    let id = query_pool!(&site.host.pool, select, query_scalar_with, fetch_one).unwrap();
    assert_session(&site, response, id, "admin").await;
    assert_eq!(count(&site, "passkeys").await, 1);
    assert_eq!(count(&site, "hosted_identity_links").await, 1);
    assert!(
        profiles::setup_code(&site.host.pool)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn an_invitation_withdrawn_after_provider_confirmation_cannot_create_membership() {
    let (fixture, running) = working_broker().await;
    let site = Site::new(&running, 2, HOME_ORIGIN).await;
    let issuer = Uuid::new_v4();
    add_profile(&site.host.pool, issuer, "admin").await;
    let code = profiles::new_code();
    invite(&site, issuer, &code).await;
    let attempt = site.enroll("join", &code, 17).await;
    confirm(&attempt.link, "github", &running, &fixture).await;
    let options = passkey_options(&site, &attempt).await;
    let revoke = Query::delete()
        .from_table("join_codes")
        .and_where(Expr::col("code_hash").eq(profiles::code_hash(&code)))
        .take();
    query_pool!(&site.host.pool, revoke, query_with, execute).unwrap();
    let response = finish_with_passkey(&site, &attempt, &options, 23).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(response.json::<Value>().await.unwrap()["code"], "code");
    assert_eq!(count(&site, "profiles").await, 1);
    assert_eq!(count(&site, "passkeys").await, 0);
    assert_eq!(count(&site, "browser_sessions").await, 0);
}
