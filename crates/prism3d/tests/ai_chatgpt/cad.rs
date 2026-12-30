use std::sync::atomic::Ordering;

use axum::response::IntoResponse;
use reqwest::StatusCode;
use serde_json::{Value, json};

use crate::{Workshop, common, signed_in};

pub(super) fn answer(body: &Value) -> axum::response::Response {
    let event = match body["model"].as_str() {
        Some("expired") => return StatusCode::UNAUTHORIZED.into_response(),
        Some("spent") => {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                axum::Json(json!({
                    "error":{"code":"subscription_sharing_usage_limit_exceeded"}
                })),
            )
                .into_response();
        }
        Some("broken") => json!({"type":"error","code":"invalid_api_key","message":"private"}),
        Some("partial") => json!({"type":"response.output_text.delta","delta":"Start"}),
        _ => json!({"type":"response.completed","response":{
            "status":"completed","output":[{
                "type":"function_call","status":"completed","call_id":"call_9",
                "name":"cad_view","arguments":"{}"
            }]
        }}),
    };
    (
        [("content-type", "text/event-stream")],
        format!("data: {event}\n\n"),
    )
        .into_response()
}

async fn ask(workshop: &Workshop, cookie: &str, saved: &Value, model: &str) -> reqwest::Response {
    let request = json!({
        "provider":saved["id"],"revision":saved["updated_at"],"model":model,
        "messages":[{"role":"user","text":"Inspect the part"}]
    });
    common::client()
        .post(format!("{}/cad/turn", workshop.url))
        .header("cookie", cookie)
        .json(&request)
        .send()
        .await
        .unwrap()
}

async fn events(workshop: &Workshop, cookie: &str, saved: &Value, model: &str) -> Vec<Value> {
    let response = ask(workshop, cookie, saved, model).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response
        .text()
        .await
        .unwrap()
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|payload| serde_json::from_str(payload).expect("JSON event"))
        .collect()
}

#[tokio::test]
async fn a_cad_turn_uses_the_callers_plan_and_recovers_only_on_explicit_request() {
    let (_db, workshop, ada) = signed_in().await;
    let saved = workshop.connected(&ada, "short").await;
    let peer = workshop.person().await;
    assert_eq!(
        ask(&workshop, &peer, &saved, "fixture").await.status(),
        StatusCode::NOT_FOUND
    );
    for (model, code) in [
        ("spent", "usage_limit"),
        ("expired", "sign_in_again"),
        ("broken", "sign_in_again"),
    ] {
        assert_eq!(
            events(&workshop, &ada, &saved, model).await,
            [json!({"type":"error","code":code})]
        );
    }
    assert_eq!(
        events(&workshop, &ada, &saved, "partial").await,
        [
            json!({"type":"text","text":"Start"}),
            json!({"type":"error","code":"unreadable_answer"})
        ]
    );
    assert_eq!(
        events(&workshop, &ada, &saved, "fixture").await,
        [json!({
            "type":"done","call":{"id":"call_9","name":"cad_view","arguments":{}},"usage":null
        })]
    );
    assert_eq!(workshop.accounts.refreshes(), 1);
}

#[tokio::test]
async fn an_expired_plan_cannot_dispatch_a_cad_turn() {
    let (_db, workshop, ada) = signed_in().await;
    let saved = workshop.connected(&ada, "short-revoked").await;
    let response = ask(&workshop, &ada, &saved, "fixture").await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "sign_in_again"
    );
    assert_eq!(workshop.accounts.reads.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_session_revoked_during_refresh_never_sends_design_context() {
    let (_db, workshop, ada) = signed_in().await;
    let saved = workshop.connected(&ada, "short-paused").await;
    let revoke = async {
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            workshop.accounts.refreshing.notified(),
        )
        .await
        .expect("refresh");
        sqlx::query("delete from profile_sign_ins")
            .execute(&workshop.host_pool)
            .await
            .unwrap();
        workshop.accounts.resume.notify_one();
    };
    let (response, ()) = tokio::join!(ask(&workshop, &ada, &saved, "fixture"), revoke);
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(workshop.accounts.reads.load(Ordering::SeqCst), 0);
}
