use super::*;
use crate::{Authenticator, Browser, Duration, Method, StatusCode, call};

async fn running(app: &common::App, session: &str) -> RunHold {
    let identity = LocalIdentity::new(app.host.clone());
    let (caller, _) = identity
        .verified_session(&headers(session))
        .await
        .unwrap()
        .unwrap();
    let (grant, verifier) = automation_access_v1::bind();
    let port = LocalAutomationPermissions::new(identity, verifier, mount().history).unwrap();
    let status = Status {
        id: RuleId(Uuid::from_u128(12)),
        revision: prism3d_contracts::automations_v1::Revision(Uuid::from_u128(13)),
        rule: RULE,
        problem: None,
        deadline: None,
    };
    let saved = port
        .administer(&grant, &caller)
        .await
        .unwrap()
        .record(status.id, status.revision);
    port.background(&grant, status, saved).await.unwrap()
}

// The timeout only bounds a broken fixture. A queued writer, not elapsed
// time, establishes that the operation reached the revocation fence.
async fn wait_for_writer(app: &common::App, run: &RunHold) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !app.host.grant_fences.change_pending(run.profile().0) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the writer must reach the held grant");
}

async fn refused_before_queueing(method: Method, suffix: &str, body: Option<serde_json::Value>) {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (user, _, _) = grace_joins(&app, &ada).await;
    let run = running(&app, &ada).await;
    let path = format!("/api/people/{}{suffix}", run.profile().0);
    tokio::select! {
        reply = call(&app, &user, method, &path, body) => assert_eq!(reply.0, StatusCode::FORBIDDEN),
        () = wait_for_writer(&app, &run) => panic!("a User queued ahead of the next run"),
    }
    assert_eq!(running(&app, &ada).await.profile(), run.profile());
}

#[tokio::test]
async fn a_user_cannot_queue_a_grant_edit_behind_a_running_rule() {
    let grant = serde_json::json!({"role":"admin","suspended":true,"version":0});
    refused_before_queueing(Method::PUT, "/access", Some(grant)).await;
}

#[tokio::test]
async fn a_user_cannot_queue_removal_behind_a_running_rule() {
    refused_before_queueing(Method::DELETE, "?version=0", None).await;
}

async fn queued_change_rechecks_the_actor(
    method: Method,
    suffix: &str,
    body: Option<serde_json::Value>,
) {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, person) = grace_joins(&app, &ada).await;
    let target = Uuid::parse_str(&person).unwrap();
    permissions::change(
        &app.host,
        &headers(&ada),
        target,
        0,
        permissions::Grant::Admin,
    )
    .await
    .unwrap();
    let grace = login(&app, &mut key).await;
    let run = running(&app, &grace).await;
    let path = format!("/api/people/{target}{suffix}");
    let request = call(&app, &ada, method, &path, body);
    tokio::pin!(request);
    tokio::select! {
        reply = &mut request => panic!("change overtook a run: {:?}", reply.0),
        () = wait_for_writer(&app, &run) => {}
    }
    // Rotate the actor's grant while the target remains fenced. The
    // original session must no longer authorize a change.
    let identity = LocalIdentity::new(app.host.clone());
    let (_, actor) = identity
        .verified_session(&headers(&ada))
        .await
        .unwrap()
        .unwrap();
    permissions::change(
        &app.host,
        &headers(&grace),
        actor.into(),
        0,
        permissions::Grant::Admin,
    )
    .await
    .unwrap();
    drop(run);
    assert_eq!(request.await.0, StatusCode::FORBIDDEN);
    assert_eq!(
        permissions::version(&app.host.pool, target).await.unwrap(),
        Some(1)
    );
}

#[tokio::test]
async fn profile_removal_waits_for_a_background_run_and_rechecks_the_actor() {
    queued_change_rechecks_the_actor(Method::DELETE, "?version=1", None).await;
}

#[tokio::test]
async fn a_grant_edit_waits_for_a_background_run_and_rechecks_the_actor() {
    let grant = serde_json::json!({"role":"admin","suspended":true,"version":1});
    queued_change_rechecks_the_actor(Method::PUT, "/access", Some(grant)).await;
}

#[tokio::test]
async fn passkey_recovery_rotates_the_grant_only_after_the_run_finishes() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let run = running(&app, &ada).await;
    let target = run.profile().0;
    let path = format!("/api/people/{target}/recovery-code");
    let (status, made) = call(&app, &ada, Method::POST, &path, None).await;
    assert_eq!(status, StatusCode::CREATED);
    let mut browser = Browser::new(&app);
    let mut phone = Authenticator::new(&browser.origin);
    let recover = browser.add(&mut phone, made["code"].as_str().unwrap());
    tokio::pin!(recover);
    tokio::select! {
        status = &mut recover => panic!("recovery overtook a run: {status}"),
        () = wait_for_writer(&app, &run) => {}
    }
    assert_eq!(
        permissions::version(&app.host.pool, target).await.unwrap(),
        Some(0)
    );
    drop(run);
    assert_eq!(recover.await, StatusCode::NO_CONTENT);
    assert_eq!(
        permissions::version(&app.host.pool, target).await.unwrap(),
        Some(1)
    );
}
