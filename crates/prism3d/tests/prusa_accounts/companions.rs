//! First enrollment saves optional workshop and personal companions without crossing scopes.

use std::sync::Arc;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use super::enrollment::{batch, draft};
use super::local::{KEY, Link, Pause, assert_code, observed_jobs};
use super::{Account, Workshop, common};

const CAMERA: &str = "rtsp://10.0.0.8/live";

fn local(address: &str) -> Value {
    json!({
        "address": address, "token": KEY, "model": "prusa-xl",
        "name": " Shared XL ", "location": " Workshop ", "share_with_workshop": true
    })
}

async fn review(w: &Workshop) -> (Uuid, Account, Value) {
    let ada = common::add_profile(&w.host_pool, "Ada").await;
    w.role(ada, "admin").await;
    let account = w.connect(ada, "Studio", "home").await;
    w.offer();
    let body = w
        .tested(ada, &account, json!([draft(" Private XL ")]))
        .await;
    (ada, account, body)
}

#[derive(Debug, PartialEq, sqlx::FromRow)]
struct Shared {
    id: Uuid,
    name: String,
    location: String,
    access_user: String,
    camera_url: Option<String>,
    camera_source: String,
}

async fn shared(w: &Workshop) -> Shared {
    machines_query!(
        &w.pool,
        query_as,
        fetch_one,
        "select id, name, location, access_user, camera_url, camera_source from printers",
    )
    .unwrap()
}

async fn assert_shared_maintenance(w: &Workshop, printer: Uuid) {
    let recommendations: Vec<(Uuid, String, i32, i32)> = machines_query!(
        &w.pool,
        query_as,
        fetch_all,
        "select printer_id, model, minimum, maximum from printer_maintenance_recommendations
         where task_id is not null and unit = 'hours' order by minimum"
    )
    .unwrap();
    assert_eq!(
        recommendations,
        [
            (printer, "prusa-xl".into(), 200, 300),
            (printer, "prusa-xl".into(), 500, 500),
            (printer, "prusa-xl".into(), 600, 800),
        ]
    );
}

#[tokio::test]
async fn first_enrollment_shares_only_the_explicit_local_connection_and_camera() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, _, mut body) = review(&w).await;
    body["printers"][0]["local"] = local(&Link::matching().serve().await);
    body["printers"][0]["local"]["camera"] = json!(CAMERA);

    let reply = w.post(ada, "enroll", body).await;
    assert_eq!(reply.status(), StatusCode::NO_CONTENT);
    assert!(reply.bytes().await.unwrap().is_empty());
    let personal = w.fleet(ada).await;
    let row = shared(&w).await;
    assert_eq!(personal.len(), 1);
    assert_eq!(personal[0]["local_id"], json!(row.id));
    assert_eq!(personal[0]["name"], "Private XL");
    assert_eq!(personal[0]["location"], "Room");
    assert!(personal[0].get("camera").is_none());
    assert_eq!(
        row,
        Shared {
            id: row.id,
            name: "Shared XL".into(),
            location: "Workshop".into(),
            access_user: "maker".into(),
            camera_url: Some(CAMERA.into()),
            camera_source: "disabled".into(),
        }
    );
    assert_shared_maintenance(&w, row.id).await;
    let jobs = tokio::time::timeout(Duration::from_secs(5), observed_jobs(&w.pool))
        .await
        .unwrap();
    assert_eq!(jobs, [(row.id, "local.gcode".into(), "started".into())]);
}

#[tokio::test]
async fn private_buddy_with_an_existing_match_leaves_workshop_settings_unchanged() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, _, mut body) = review(&w).await;
    body["printers"][0]["local"] = local(&Link::matching().serve().await);
    body["printers"][0]["local"]["camera"] = json!(CAMERA);
    assert_eq!(
        w.post(ada, "enroll", body).await.status(),
        StatusCode::NO_CONTENT
    );
    let existing = shared(&w).await;

    let bob = common::add_profile(&w.host_pool, "Bob").await;
    w.role(bob, "admin").await;
    let account = w.connect(bob, "Studio", "home").await;
    let mut body = w.tested(bob, &account, json!([draft("Bob XL")])).await;
    body["printers"][0]["local_id"] = json!(existing.id);
    body["printers"][0]["buddy_camera"] = json!("192.168.1.77");
    assert_eq!(
        w.post(bob, "enroll", body).await.status(),
        StatusCode::NO_CONTENT
    );

    let personal = w.fleet(bob).await;
    assert_eq!(personal.len(), 1);
    assert_eq!(personal[0]["local_id"], json!(existing.id));
    assert_eq!(personal[0]["camera"]["kind"], "rtsp");
    assert_eq!(personal[0]["camera"]["shown"], "rtsp://192.168.1.77/live");
    assert!(w.fleet(ada).await[0].get("camera").is_none());
    assert_eq!(shared(&w).await, existing);
}

#[tokio::test]
async fn private_buddy_without_a_local_connection_does_not_create_one() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, _, mut body) = review(&w).await;
    body["printers"][0]["buddy_camera"] = json!("172.16.2.5");
    assert_eq!(
        w.post(ada, "enroll", body).await.status(),
        StatusCode::NO_CONTENT
    );
    let personal = w.fleet(ada).await;
    assert_eq!(personal[0]["camera"]["shown"], "rtsp://172.16.2.5/live");
    assert!(personal[0].get("local_id").is_none());
    w.no_local().await;
}

#[tokio::test]
async fn stale_review_in_the_batch_rolls_back_both_connections_and_recovers_after_review() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, account, _) = review(&w).await;
    w.prusa.detail("b", json!({"id":"b","online":true}));
    let drafts = json!([draft("Private XL"), {"id":"b","name":"Second"}]);
    let mut body = w.tested(ada, &account, drafts.clone()).await;
    body["printers"][0]["local"] = local(&Link::matching().serve().await);
    body["printers"][0]["local"]["camera"] = json!(CAMERA);
    body["printers"][1]["proof"] = json!("wrong");
    assert_code(
        w.post(ada, "enroll", body).await,
        StatusCode::CONFLICT,
        "prusa_review_changed",
    )
    .await;
    w.no_local().await;
    assert!(w.fleet(ada).await.is_empty());

    let mut reviewed = w.tested(ada, &account, drafts).await;
    reviewed["printers"][0]["local"] = local(&Link::matching().serve().await);
    assert_eq!(
        w.post(ada, "enroll", reviewed).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(w.fleet(ada).await.len(), 2);
    assert_eq!(shared(&w).await.name, "Shared XL");
}

#[tokio::test]
async fn companion_input_errors_name_the_fix_without_enrolling_the_printer() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, account, body) = review(&w).await;
    let mut selected = body["printers"][0].clone();
    selected["local"] = local("printer.test");
    for (field, value, code) in [
        ("share_with_workshop", json!(false), "prusa_share_required"),
        ("camera", json!("10.0.0.8"), "prusa_camera_url"),
        ("token", json!(" "), "prusalink_token"),
    ] {
        let mut invalid = selected.clone();
        invalid["local"][field] = value;
        assert_code(
            w.post(ada, "enroll", batch(&account, json!([invalid])))
                .await,
            StatusCode::UNPROCESSABLE_ENTITY,
            code,
        )
        .await;
    }
    selected["buddy_camera"] = json!("10.0.0.8");
    assert_code(
        w.post(ada, "enroll", batch(&account, json!([selected])))
            .await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "prusa_camera_scope",
    )
    .await;
    let mut invalid = body;
    invalid["printers"][0]["buddy_camera"] = json!("203.0.113.8");
    assert_code(
        w.post(ada, "enroll", invalid).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "prusa_buddy_camera",
    )
    .await;
    assert!(w.fleet(ada).await.is_empty());
    w.no_local().await;
}

#[tokio::test]
async fn prusalink_rejection_allows_retry_but_different_hardware_cannot_enroll() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, account, mut body) = review(&w).await;
    let address = Link::matching().serve().await;
    body["printers"][0]["local"] = local(&address);
    body["printers"][0]["local"]["token"] = json!("wrong");
    assert_code(
        w.post(ada, "enroll", body).await,
        StatusCode::BAD_GATEWAY,
        "prusalink_auth",
    )
    .await;

    w.prusa.detail(
        "a",
        json!({"id":"a","organization_id":42,"online":true,"serial":"CZPX0422X003XC01235"}),
    );
    let mut body = w.tested(ada, &account, json!([draft("Private XL")])).await;
    body["printers"][0]["local"] = local(&address);
    assert_code(
        w.post(ada, "enroll", body).await,
        StatusCode::CONFLICT,
        "prusa_identity_mismatch",
    )
    .await;
    w.no_local().await;
    assert!(w.fleet(ada).await.is_empty());

    w.offer();
    let mut corrected = w.tested(ada, &account, json!([draft("Private XL")])).await;
    corrected["printers"][0]["local"] = local(&Link::matching().serve().await);
    assert_eq!(
        w.post(ada, "enroll", corrected).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        w.fleet(ada).await[0]["local_id"],
        json!(shared(&w).await.id)
    );
}

#[tokio::test]
async fn losing_admin_during_the_local_probe_prevents_enrollment_without_blocking_revocation() {
    let db = common::database().await;
    let w = Workshop::new(&db).await;
    let (ada, _, mut body) = review(&w).await;
    let pause = Arc::new(Pause::default());
    body["printers"][0]["local"] = local(&Link::paused(pause.clone()).serve().await);
    let mut buddy = body.clone();
    buddy["printers"][0]["local"] = Value::Null;
    buddy["printers"][0]["buddy_camera"] = json!("192.168.1.77");
    w.role(ada, "user").await;
    assert_eq!(
        w.post(ada, "enroll", buddy).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        w.post(ada, "enroll", body.clone()).await.status(),
        StatusCode::FORBIDDEN
    );

    w.role(ada, "admin").await;
    let revoke = async {
        pause.waiting.notified().await;
        w.role(ada, "user").await;
        pause.resume.notify_one();
    };
    let (reply, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(w.post(ada, "enroll", body), revoke)
    })
    .await
    .unwrap();
    assert_eq!(reply.status(), StatusCode::FORBIDDEN);
    assert!(w.fleet(ada).await.is_empty());
    w.no_local().await;
}
