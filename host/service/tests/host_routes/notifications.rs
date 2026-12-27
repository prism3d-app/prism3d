#[path = "notifications/home_assistant.rs"]
pub(super) mod home_assistant;

use prism3d_contracts::host::notifications_v1::{
    Caller, Content, Destination, Error, Notifications, bind,
};
use prism3d_host::{
    HomeAssistantMonitor, HostPool, Reach, SettingsKey, checked_settings_key,
    notifications::Delivery, settings_routes,
};
use prism3d_identity::cookie::Way;
use reqwest::{Method, StatusCode, header};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

use super::Server;
use crate::support::{PASSKEY, VERSION, database, fixture_query, host, member, session_headers};

const PATH: &str = "/api/settings/notifications";

fn request(server: &Server, method: Method) -> reqwest::RequestBuilder {
    server
        .client
        .request(method, format!("{}{PATH}", server.origin))
        .headers(session_headers(Way::Passkey(PASSKEY), VERSION))
}

async fn settings(pool: &HostPool, key: Option<SettingsKey>) -> Server {
    let local = host(pool).await;
    let monitor = HomeAssistantMonitor::start_without_filament(pool)
        .await
        .unwrap();
    member(pool, &[]).await;
    Server::start(settings_routes(
        &local,
        key.map(Arc::new),
        Reach::default(),
        monitor,
    ))
    .await
}

async fn promote(pool: &HostPool) {
    fixture_query!(
        execute,
        pool,
        "update profiles set workshop_role='admin',printer_ids=null"
    )
    .unwrap();
}

async fn edit(server: &Server, action: Value) -> StatusCode {
    request(server, Method::PUT)
        .json(&action)
        .send()
        .await
        .unwrap()
        .status()
}

async fn refused(server: &Server, action: Value, status: StatusCode, code: &str) {
    let response = request(server, Method::PUT)
        .json(&action)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), status);
    let error: Value = response.json().await.unwrap();
    assert_eq!(error["code"], code);
}

async fn overview(server: &Server) -> Value {
    let response = request(server, Method::GET).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response.json().await.unwrap()
}

fn target(row: &Value) -> Destination {
    let id: Uuid = serde_json::from_value(row["id"].clone()).unwrap();
    let revision: Uuid = serde_json::from_value(row["revision"].clone()).unwrap();
    Destination {
        id: id.into(),
        revision: revision.into(),
    }
}

fn key() -> Option<SettingsKey> {
    SettingsKey::from_hex(&"ab".repeat(32))
}

#[tokio::test]
async fn destinations_require_current_admin_and_never_return_credentials() {
    let db = database().await;
    let pool = &db.pool;
    let server = settings(pool, key()).await;
    assert_eq!(server.get(PATH).await.status(), StatusCode::UNAUTHORIZED);
    let add = json!({"action":"add","name":"Phone","enabled":true,"target":{"provider":"ntfy","topic":"private-test","token":"fixture-only"}});
    for method in [Method::GET, Method::PUT] {
        let refused = request(&server, method)
            .header("x-prism3d-role", "admin")
            .json(&add)
            .send()
            .await
            .unwrap();
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }
    promote(pool).await;
    let stale = request(&server, Method::PUT)
        .header("x-filament-if-profile", Uuid::nil().to_string())
        .json(&add)
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::UNAUTHORIZED);
    let response = request(&server, Method::PUT)
        .json(&add)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let view = request(&server, Method::GET).send().await.unwrap();
    assert_eq!(view.headers()[header::CACHE_CONTROL], "private, no-store");
    let saved: Value = view.json().await.unwrap();
    let row = &saved["destinations"][0];
    let id = row["id"].as_str().unwrap();
    let revision = row["revision"].as_str().unwrap();
    assert_eq!(
        saved,
        json!({"source_revision":null,"destinations":[{"id":id,"revision":revision,"name":"Phone","enabled":true,"provider":"ntfy","needs_relink":false}]})
    );
    let sealed: Vec<u8> = fixture_query!(
        pool,
        query_scalar,
        fetch_one,
        "select sealed_ntfy from notification_destinations"
    )
    .unwrap();
    let raw = String::from_utf8_lossy(&sealed);
    assert!(!raw.contains("fixture-only")); // allow-text-assert: token not in plaintext
    assert!(!raw.contains("private-test")); // allow-text-assert: topic not in plaintext
}

#[tokio::test]
async fn key_replacement_requires_consent_and_fences_the_old_process() {
    let db = database().await;
    let server = settings(&db.pool, key()).await;
    promote(&db.pool).await;
    let add = json!({"action":"add","name":"Phone","enabled":false,"target":{"provider":"ntfy","topic":"private-test"}});
    assert_eq!(edit(&server, add.clone()).await, StatusCode::NO_CONTENT);
    let changed = || SettingsKey::from_hex(&"ef".repeat(32));
    assert!(
        checked_settings_key(&db.pool, changed(), false)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        overview(&server).await["destinations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(
        checked_settings_key(&db.pool, changed(), true)
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(overview(&server).await["destinations"], json!([]));
    refused(
        &server,
        add,
        StatusCode::CONFLICT,
        "notification_key_unavailable",
    )
    .await;
}

#[tokio::test]
async fn disabled_changed_and_removed_references_cannot_dispatch() {
    let db = database().await;
    let server = settings(&db.pool, key()).await;
    promote(&db.pool).await;
    let add = json!({"action":"add","name":"Phone","enabled":false,"target":{"provider":"ntfy","topic":"test"}});
    assert_eq!(edit(&server, add).await, StatusCode::NO_CONTENT);
    let (grant, access) = bind(Caller::Storage);
    let port = Delivery::new(db.pool.clone(), access, None, None);
    let first = &overview(&server).await["destinations"][0];
    let disabled = target(first);
    let send = || port.deliver(&grant, Uuid::new_v4().into(), disabled, Content::LowSpace);
    assert_eq!(send().await, Err(Error::Disabled));
    let enable =
        json!({"action":"enable","enabled":true,"id":first["id"],"revision":first["revision"]});
    assert_eq!(edit(&server, enable.clone()).await, StatusCode::NO_CONTENT);
    refused(
        &server,
        enable,
        StatusCode::CONFLICT,
        "notification_destination_changed",
    )
    .await;
    let second = &overview(&server).await["destinations"][0];
    assert_ne!(target(second).revision, disabled.revision);
    assert_eq!(send().await, Err(Error::Changed));
    assert_eq!(port.destinations(&grant).await, Ok(vec![target(second)]));
    let remove = json!({"action":"remove","id":second["id"],"revision":second["revision"]});
    assert_eq!(edit(&server, remove).await, StatusCode::NO_CONTENT);
    assert_eq!(port.destinations(&grant).await, Ok(vec![]));
    assert_eq!(
        port.deliver(
            &grant,
            Uuid::new_v4().into(),
            target(second),
            Content::LowSpace
        )
        .await,
        Err(Error::Changed)
    );
}

#[tokio::test]
async fn invalid_destinations_cannot_be_saved_or_echoed() {
    let db = database().await;
    let server = settings(&db.pool, key()).await;
    promote(&db.pool).await;
    for target in [
        json!({"provider":"ntfy","server":"http://ntfy.sh","topic":"test"}),
        json!({"provider":"ntfy","topic":"a,b"}),
        json!({"provider":"ntfy","topic":"single","token":"x\r\ny"}),
        json!({"provider":"home_assistant","service":"switch.turn_on","source_revision":Uuid::nil()}),
        json!({"provider":"home_assistant","service":"notify.mobile.extra","source_revision":Uuid::nil()}),
        json!({"provider":"home_assistant","service":"notify.","source_revision":Uuid::nil()}),
    ] {
        let add = json!({"action":"add","name":"Phone","enabled":true,"target":target});
        refused(
            &server,
            add,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_notification_destination",
        )
        .await;
    }
    let empty = json!({"action":"add","name":" ","enabled":true,"target":{"provider":"ntfy","topic":"test"}});
    refused(
        &server,
        empty,
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_notification_destination",
    )
    .await;
    assert_eq!(overview(&server).await["destinations"], json!([]));
}

#[tokio::test]
async fn json_rejections_never_echo_private_input() {
    let db = database().await;
    let server = settings(&db.pool, key()).await;
    promote(&db.pool).await;
    for target in [
        json!({"provider":"home_assistant","token":"private-sentinel","source_revision":Uuid::nil()}),
        json!({"provider":"private-sentinel"}),
    ] {
        let add = json!({"action":"add","name":"Phone","enabled":true,"target":target});
        let response = request(&server, Method::PUT)
            .json(&add)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert!(!response.text().await.unwrap().contains("private-sentinel")); // allow-text-assert: no echo of secret input
    }
    assert_eq!(overview(&server).await["destinations"], json!([]));
}
