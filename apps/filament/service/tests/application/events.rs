//! Drive the real relay with an owner notice. The opening comment is not
//! a protected event; anything after it must pass current admission.

use std::time::Duration;

use filament_service::Database;
use reqwest::{RequestBuilder, Response};
use tokio::time::timeout;

use crate::support::local;

pub(super) async fn open(request: RequestBuilder) -> Response {
    let mut response = request.send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    assert_eq!(frame(&mut response).await.as_deref(), Some(": open\n\n"));
    response
}

// Only one notice is in flight. A frame may span multiple HTTP chunks.
async fn frame(stream: &mut Response) -> Option<String> {
    timeout(Duration::from_secs(10), async {
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.chunk().await.expect("clean HTTP stream") {
            bytes.extend_from_slice(&chunk);
            if bytes.ends_with(b"\n\n") {
                return Some(String::from_utf8(bytes).unwrap());
            }
        }
        assert!(bytes.is_empty(), "partial event on close");
        None
    })
    .await
    .expect("event or EOF before the heartbeat")
}

pub(super) async fn notify(pool: &Database) {
    crate::owner_sql!(
        pool,
        sqlx::query("insert into filament_notices (notice) values ('places:ABC')"),
        execute
    )
    .unwrap();
}

pub(super) async fn delivered(stream: &mut Response) {
    let event = frame(stream).await.expect("authorized inventory event");
    let (name, body) = event.trim_end().split_once('\n').unwrap();
    assert_eq!(name, "event: places");
    let data: serde_json::Value =
        serde_json::from_str(body.strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(data, serde_json::json!({"ids":["ABC"]}));
}

pub(super) async fn closed(mut stream: Response) {
    assert_eq!(frame(&mut stream).await, None);
}

#[tokio::test]
async fn standalone_sign_out_stops_only_the_original_browser_using_a_synced_key() {
    let (service, user) = local::with_user().await;
    let url = service.url("/api/filament/events");
    let first = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let cookie = user.cookie(0).await;
    let subscribe = || first.get(&url).header("cookie", &cookie);
    let second = user.client(0).await;
    let mut revoked = open(subscribe()).await;
    let mut other = open(second.get(&url)).await;
    notify(&service.pool).await;
    delivered(&mut revoked).await;
    delivered(&mut other).await;
    let logout = first
        .post(service.url("/logout"))
        .header("cookie", &cookie)
        .header("origin", "https://prism3d.example")
        .send()
        .await
        .unwrap();
    assert_eq!(logout.status(), 303);
    assert_eq!(subscribe().send().await.unwrap().status(), 401);
    notify(&service.pool).await;
    closed(revoked).await;
    delivered(&mut other).await;
}

#[tokio::test]
async fn standalone_inventory_traffic_neither_renews_nor_outlives_shared_idle_time() {
    let (service, user) = local::with_user().await;
    let client = user.client(0).await;
    let url = service.url("/api/filament/events");
    let deadline: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
        "update browser_sessions set mode = 'shared', idle_deadline = now() + interval '5 minutes'
         where profile_id = $1 returning idle_deadline",
    )
    .bind(user.id)
    .fetch_one(&service.host_pool)
    .await
    .unwrap();
    let mut stream = open(client.get(&url)).await;
    notify(&service.pool).await;
    delivered(&mut stream).await;
    let expired = sqlx::query(
        "update browser_sessions set idle_deadline = now() - interval '1 second'
         where profile_id = $1 and idle_deadline = $2",
    )
    .bind(user.id)
    .bind(deadline)
    .execute(&service.host_pool)
    .await
    .unwrap();
    assert_eq!(
        expired.rows_affected(),
        1,
        "stream must not renew idle time"
    );
    notify(&service.pool).await;
    closed(stream).await;
    assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
}

#[tokio::test]
async fn standalone_stream_fails_closed_on_host_outage_and_a_new_subscription_recovers() {
    let (service, user) = local::with_user().await;
    let url = service.url("/api/filament/events");
    let client = user.client(0).await;
    let events = open(client.get(&url)).await;
    sqlx::query("alter table profiles rename to unavailable")
        .execute(&service.host_pool)
        .await
        .unwrap();
    notify(&service.pool).await;
    closed(events).await;
    sqlx::query("alter table unavailable rename to profiles")
        .execute(&service.host_pool)
        .await
        .unwrap();
    let mut resumed = open(client.get(&url)).await;
    notify(&service.pool).await;
    delivered(&mut resumed).await;
}
