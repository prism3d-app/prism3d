use std::{sync::Arc, time::Duration};

use crate::permissions::{Action, Job, hold};
use axum::http::{HeaderMap, header};
use chrono::{TimeDelta, Utc};
use prism3d_host::HostTransaction;
use prism3d_identity::{
    Host, Product, Secrets, cookie::Way, cookie_headers::SESSION_COOKIE, sign_in::checked_session,
};
use sqlx::PgConnection;
use uuid::Uuid;

#[tokio::test]
async fn a_caller_expiring_while_waiting_for_the_profile_cannot_operate() {
    let db = test_support::host_database().await;
    let profile = Uuid::new_v4();
    let link = sqlx::query_scalar(
        "with saved as (
            insert into profiles(id, name, workshop_role) values ($1, 'Ada', 'admin') returning id
         )
         insert into profile_sign_ins(profile_id, issuer, subject, provider_name)
         select id, 'https://test.invalid', 'ada', 'Test' from saved
         returning link_id",
    )
    .bind(profile)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let (host, provider) = workshop(db.pool.clone().into());
    // Admit real evidence with four seconds remaining on its personal deadline.
    let expires_at = Utc::now() + TimeDelta::seconds(4);
    let cookie = test_support::browser_cookie_at(
        &host.pool,
        &host.session_key,
        Way::Linked { provider, link },
        profile,
        0,
        expires_at - TimeDelta::days(14),
    )
    .await;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("{SESSION_COOKIE}={cookie}").parse().unwrap(),
    );
    let caller = checked_session(&host, &headers).await.unwrap().unwrap();

    let mut grant_change = db.pool.begin().await.unwrap();
    sqlx::query("select id from profiles where id=$1 for update")
        .bind(profile)
        .execute(&mut *grant_change)
        .await
        .unwrap();
    let mut operation = db.pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("select pg_backend_pid()")
        .fetch_one(&mut *operation)
        .await
        .unwrap();
    let mut operation = HostTransaction::Postgres(operation);
    let action = Action::Operate {
        printer: Uuid::new_v4(),
        job: Job::Observed,
    };
    let decision =
        tokio::spawn(async move { hold(&mut operation, &caller, action).await.unwrap() });
    tokio::time::timeout(
        Duration::from_secs(2),
        wait_for_lock(&mut grant_change, pid),
    )
    .await
    .expect("permission check is waiting on the profile");
    tokio::time::sleep((expires_at - Utc::now()).to_std().unwrap_or_default()).await;
    grant_change.rollback().await.unwrap();
    assert!(!decision.await.unwrap());
}

fn workshop(pool: prism3d_host::HostPool) -> (Host, Uuid) {
    let providers = prism3d_identity::read_providers(
        "[providers.test]\nname = \"Test\"\nissuer = \"https://test.invalid\"\n\
         client_id = \"fixture\"\nclient_secret_env = \"TEST_SECRET\"\n",
        &Secrets {
            env: &|_| Some("fixture".into()),
            ..Secrets::deployment()
        },
    )
    .unwrap();
    let provider = providers[0].id;
    let host = Host {
        product: Product::Prism3D,
        pool,
        grant_fences: Default::default(),
        session_key: Arc::new([17; 32]),
        public_url: "http://localhost".into(),
        providers: Arc::new(providers),
        hosted_approvals: None,
        http: reqwest::Client::new(),
        web_index: None,
        login_index: None,
    };
    (host, provider)
}

async fn wait_for_lock(db: &mut PgConnection, pid: i32) {
    loop {
        let waiting: bool = sqlx::query_scalar("select cardinality(pg_blocking_pids($1)) > 0")
            .bind(pid)
            .fetch_one(&mut *db)
            .await
            .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
