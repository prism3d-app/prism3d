//! The provider may refuse, disconnect, or stay open until the browser stops it.

use std::convert::Infallible;

use axum::Json;
use axum::body::Body;
use axum::response::IntoResponse;
use tokio::sync::mpsc;
use tokio::time::timeout;

use super::*;

fn error(code: &str) -> Value {
    json!({"type": "error", "code": code})
}

fn proposal(index: u32, name: &str, arguments: &str) -> String {
    chunk(
        json!({"tool_calls": [{
            "index": index, "id": format!("call_{index}"), "type": "function",
            "function": {"name": name, "arguments": arguments}
        }]}),
        None,
    )
}

#[tokio::test]
async fn refusals_hide_provider_messages_and_credentials_and_retry_only_on_an_explicit_turn() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let request = turn(&chat.saved);
    let other = Chat::connect(&workshop, &admin, Some(KEY)).await;
    for (status, code) in [
        (StatusCode::TOO_MANY_REQUESTS, "usage_limit"),
        (StatusCode::UNAUTHORIZED, "key_refused"),
        (StatusCode::BAD_REQUEST, "refused"),
        (StatusCode::INTERNAL_SERVER_ERROR, "provider_error"),
    ] {
        let refusal = Json(json!({"error": {"message": format!("private details: {KEY}")}}));
        chat.answer((status, refusal).into_response());
        chat.answer(complete());
        assert_eq!(
            workshop.events(&admin, &request).await,
            [error(code)],
            "{status}"
        );
        assert!(other.requests().is_empty());
        assert_eq!(workshop.events(&admin, &request).await, expected_text());
    }
}

#[tokio::test]
async fn gemini_http_400_distinguishes_invalid_keys_from_other_refusals() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (status, saved) = workshop
        .add(&admin, json!({"kind":"gemini","key":KEY}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    for (model, code) in [("bad-key", "key_refused"), ("bad-request", "refused")] {
        let mut request = turn(&saved);
        request["model"] = json!(model);
        assert_eq!(workshop.events(&admin, &request).await, [error(code)]);
    }
    assert!(chat.requests().is_empty());
}

#[tokio::test]
async fn a_content_filter_finish_withholds_the_proposed_call() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let call = proposal(0, "cad_view", r#"{"side":"top"}"#);
    chat.answer(stream(format!("{call}{}{DONE}", finish("content_filter"))));
    assert_eq!(
        workshop.events(&admin, &turn(&chat.saved)).await,
        [error("refused")]
    );
}

#[tokio::test]
async fn a_non_streaming_success_cannot_supply_a_turn() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let answer = json!({"choices": [{"message": {"role": "assistant", "content": "Radius"}}]});
    chat.answer(Json(answer).into_response());
    assert_eq!(
        workshop.events(&admin, &turn(&chat.saved)).await,
        [error("unsupported_streaming")]
    );
}

#[tokio::test]
async fn an_incomplete_or_malformed_call_never_reaches_the_browser_or_the_next_turn() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let request = turn(&chat.saved);
    let call = proposal(0, "cad_view", r#"{"side":"top"}"#);
    let second = proposal(1, "cad_measure", "{}");
    let finished = finish("tool_calls");
    for malformed in [
        format!("{call}{finished}"),
        format!("{call}{DONE}"),
        format!("{call}{}{DONE}", finish("stop")),
        format!("{call}{second}{finished}{DONE}"),
        format!("{second}{finished}{DONE}"),
        format!("{}{finished}{DONE}", proposal(0, "cad_view", "{")),
        format!("{}{finished}{DONE}", proposal(0, "cad_view", "[]")),
        format!("{}{finished}{DONE}", proposal(0, "print", "{}")),
        format!("data: {{\n\n{call}{finished}{DONE}"),
    ] {
        chat.answer(stream(malformed.clone()));
        assert_eq!(
            workshop.events(&admin, &request).await,
            [error("unreadable_answer")],
            "{malformed}"
        );
    }
    chat.answer(complete());
    assert_eq!(workshop.events(&admin, &request).await, expected_text());
}

#[tokio::test]
async fn a_turn_counts_the_whole_upstream_stream_including_comments() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let comment = format!(": {}\n\n", "x".repeat(8192 - 4));
    let padding = comment.repeat(1024);
    chat.answer(stream(format!(
        "{padding}{}{}{DONE}",
        text("Late"),
        finish("stop")
    )));
    assert_eq!(
        workshop.events(&admin, &turn(&chat.saved)).await,
        [error("answer")]
    );
}

/// The upstream body owns the receiver. Its drop, not a timer or a second
/// provider write, tells the test that the Host actually closed the request.
async fn after_first_delta(
    workshop: &Workshop,
    cookie: &str,
    chat: &Chat,
) -> (Events, mpsc::Sender<String>) {
    let (send, receive) = mpsc::channel(1);
    send.try_send(text("Radius")).unwrap();
    let chunks = futures::stream::unfold(receive, |mut receive| async move {
        let data = receive.recv().await?;
        Some((Ok::<_, Infallible>(data), receive))
    });
    chat.answer(stream(Body::from_stream(chunks)));
    let mut events = workshop.open_turn(cookie, &turn(&chat.saved)).await;
    assert_eq!(
        events.next().await,
        Some(json!({"type": "text", "text": "Radius"}))
    );
    assert!(!send.is_closed());
    (events, send)
}

#[tokio::test]
async fn an_unpolled_browser_body_cannot_keep_the_provider_alive_past_the_deadline() {
    use futures::StreamExt;
    use tower::ServiceExt;

    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (send, receive) = mpsc::channel(1);
    send.try_send(text("first").repeat(8)).unwrap();
    let chunks = futures::stream::unfold(receive, |mut receive| async move {
        let data = receive.recv().await?;
        Some((Ok::<_, Infallible>(data), receive))
    });
    chat.answer(stream(Body::from_stream(chunks)));
    // Poll the actual response body once. No HTTP socket buffers can
    // accidentally keep draining the SSE stream on the browser's behalf.
    let request = axum::http::Request::post("/api/ai/cad/turn")
        .header(header::COOKIE, admin)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(turn(&chat.saved).to_string()))
        .unwrap();
    let response = workshop.router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    let first = body.next().await.unwrap().unwrap();
    let parse = |bytes: &[u8]| {
        let data = std::str::from_utf8(bytes)
            .unwrap()
            .strip_prefix("data:")
            .unwrap();
        serde_json::from_str::<Value>(data).unwrap()
    };
    assert_eq!(parse(&first), json!({"type":"text","text":"first"}));
    assert!(!send.is_closed());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11)).await;
    tokio::time::resume();
    timeout(Duration::from_secs(3), send.closed())
        .await
        .expect("upstream closed without draining the browser");
    assert_eq!(
        parse(&body.next().await.unwrap().unwrap()),
        error("timeout")
    );
    assert!(body.next().await.is_none());
}

#[tokio::test]
async fn stopping_after_the_first_delta_closes_an_idle_provider_connection() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (events, send) = after_first_delta(&workshop, &admin, &chat).await;
    drop(events);
    timeout(Duration::from_secs(5), send.closed())
        .await
        .expect("provider disconnected on Stop");
}

#[tokio::test]
async fn a_complete_call_ends_the_turn_without_waiting_for_the_provider_to_disconnect() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (events, send) = after_first_delta(&workshop, &admin, &chat).await;
    let call = proposal(0, "cad_measure", r#"{"edge":7}"#);
    send.send(format!("{call}{}{DONE}", finish("tool_calls")))
        .await
        .unwrap();
    let done = json!({
        "type": "done", "usage": null,
        "call": {"id": "call_0", "name": "cad_measure", "arguments": {"edge": 7}}
    });
    assert_eq!(events.remaining().await, [done]);
    timeout(Duration::from_secs(5), send.closed())
        .await
        .expect("provider disconnected at [DONE]");
}

async fn lost_access(events: Events, send: mpsc::Sender<String>) {
    let call = proposal(0, "cad_measure", r#"{"edge":7}"#);
    let late = format!("{}{call}{}{DONE}", text("Late"), finish("tool_calls"));
    // An independent access check may already have closed the stream.
    let _ = send.send(late).await;
    assert_eq!(events.remaining().await, [error("access_lost")]);
    timeout(Duration::from_secs(5), send.closed())
        .await
        .expect("revocation stopped the request");
}

#[tokio::test]
async fn changing_a_provider_mid_turn_withholds_later_text_and_proposals() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (events, send) = after_first_delta(&workshop, &admin, &chat).await;
    let replacement = workshop.local("replacement/v1", None);
    let (status, _) = workshop
        .change(&admin, &chat.saved["id"], replacement)
        .await;
    assert_eq!(status, StatusCode::OK);
    lost_access(events, send).await;
}

#[tokio::test]
async fn removing_a_connection_stops_an_idle_turn_without_another_provider_event() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (events, send) = after_first_delta(&workshop, &admin, &chat).await;
    assert_eq!(
        workshop.remove(&admin, &chat.saved["id"]).await,
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_secs(5), send.closed())
        .await
        .expect("the silent provider was disconnected before the turn timeout");
    assert_eq!(events.remaining().await, [error("access_lost")]);
}

#[tokio::test]
async fn signing_out_stops_that_turn_even_if_another_browser_keeps_the_same_profile() {
    let db = common::database().await;
    let (workshop, _, chat) = local(&db).await;
    let profile = common::add_profile(&db.host_pool, "Ada").await;
    let first = common::profile_cookie(&db.host_pool, workshop.provider, profile).await;
    let second = common::profile_cookie(&db.host_pool, workshop.provider, profile).await;
    let (events, send) = after_first_delta(&workshop, &first, &chat).await;
    let base = workshop.url.strip_suffix("/api/ai/providers").unwrap();
    let logout = common::client()
        .post(format!("{base}/logout"))
        .header(header::ORIGIN, base.replace("127.0.0.1", "localhost"))
        .header(header::COOKIE, &first)
        .send()
        .await
        .unwrap();
    assert_eq!(logout.status(), StatusCode::SEE_OTHER);
    lost_access(events, send).await;
    chat.answer(complete());
    assert_eq!(
        workshop.events(&second, &turn(&chat.saved)).await,
        expected_text()
    );
}
