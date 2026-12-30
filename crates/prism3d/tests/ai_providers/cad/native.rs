//! Real Host admission and turn handling with simulated native providers.

use super::*;
use axum::body::Body;
use axum::http::HeaderMap;
use axum::response::Response as Reply;
use axum::routing::post;
use std::convert::Infallible;
use tokio::sync::mpsc;

fn events(values: &[Value]) -> Reply {
    stream(
        values
            .iter()
            .map(|value| format!("data: {value}\n\n"))
            .collect::<String>(),
    )
}

fn tool_call() -> Value {
    json!({"type":"function_call","id":"fc_1","status":"completed","call_id":"call_1",
        "name":"cad_view","arguments":"{}"})
}

pub(crate) fn responses(body: &Value) -> Reply {
    assert_eq!(body["store"], false);
    assert_eq!(body["parallel_tool_calls"], false);
    assert_eq!(body["tools"].as_array().unwrap().len(), 3);
    let input = body["input"].as_array().unwrap();
    assert_eq!(
        input[0]["content"][1]["image_url"],
        format!("data:image/png;base64,{PNG}")
    );
    let reasoning = json!({"type":"reasoning","id":"rs_1","summary":[],
        "encrypted_content":"private-provider-state"});
    if input.len() > 1 {
        let items: Vec<_> = input.iter().map(|item| item["type"].as_str()).collect();
        assert_eq!(
            &items[1..],
            [
                Some("reasoning"),
                Some("function_call"),
                Some("function_call_output")
            ]
        );
        assert_eq!(
            input[1]["encrypted_content"],
            reasoning["encrypted_content"]
        );
        assert_eq!(input[2]["call_id"], "call_1");
        assert_eq!(input[3]["call_id"], "call_1");
        return events(&[json!({"type":"response.incomplete","response":{
            "incomplete_details":{"reason":"max_output_tokens"}}})]);
    }
    events(&[json!({"type":"response.completed","response":{
        "status":"completed","output":[reasoning,tool_call()],
        "usage":{"input_tokens":12,"output_tokens":6}}})])
}

pub(crate) fn anthropic(body: &Value) -> Reply {
    assert_eq!(body["tools"].as_array().unwrap().len(), 3);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages[0]["content"][1]["source"]["data"], PNG);
    if messages.len() > 1 {
        let blocks = messages[1]["content"].as_array().unwrap();
        assert_eq!(blocks.last().unwrap()["id"], "call_1");
        assert_eq!(messages[2]["content"][0]["tool_use_id"], "call_1");
        return events(&[json!({"type":"error","error":{"type":"rate_limit_error"}})]);
    }
    events(&[
        json!({"type":"message_start","message":{"id":"msg_1","type":"message",
            "role":"assistant","content":[],"usage":{"input_tokens":12,"output_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{
            "type":"tool_use","name":"cad_view","id":"call_1","input":{}}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":6}}),
        json!({"type":"message_stop"}),
    ])
}

pub(crate) fn gemini(body: &Value) -> Reply {
    let contents = body["contents"].as_array().unwrap();
    if contents[0]["parts"].as_array().unwrap().len() == 1 {
        return events(&[json!({"candidates":[{"index":0,"content":{"role":"model",
            "parts":[{"text":"Radius: 3 mm"}]},"finishReason":"STOP"}]})]);
    }
    let picture = &contents[0]["parts"][1];
    assert_eq!(picture["inlineData"]["data"], PNG);
    if contents.len() > 1 {
        let part = &contents[1]["parts"][0];
        assert_eq!(part["thoughtSignature"], "private-provider-state");
        assert_eq!(part["functionCall"]["id"], "call_1");
        assert_eq!(contents[2]["parts"][0]["functionResponse"]["id"], "call_1");
        return events(&[json!({"candidates":[{"finishReason":"MAX_TOKENS"}]})]);
    }
    events(&[
        json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{
        "thoughtSignature":"private-provider-state",
        "functionCall":{"name":"cad_view","id":"call_1","args":{}}}]},"finishReason":"STOP"}],
        "usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":6,"totalTokenCount":18}}),
    ])
}

async fn native_turn(workshop: &Workshop, admin: &str, kind: &str) -> Value {
    let (status, saved) = workshop.add(admin, json!({"kind":kind,"key":KEY})).await;
    assert_eq!(status, StatusCode::CREATED);
    let mut request = turn(&saved);
    request["messages"][0]["images"] = json!([{"media_type":"image/png","data":PNG}]);
    let [mut done]: [_; 1] = workshop
        .events(admin, &request)
        .await
        .try_into()
        .expect("single result");
    let call = &mut done["call"];
    let state = call.as_object_mut().expect("call").remove("continuation");
    if kind != "anthropic" {
        let sealed = state
            .as_ref()
            .and_then(Value::as_str)
            .expect("sealed continuation");
        assert_ne!(sealed, "private-provider-state");
    }
    assert_eq!(
        done,
        json!({"type":"done","call":{"id":"call_1","name":"cad_view","arguments":{}},
        "usage":{"input_tokens":12,"output_tokens":6}})
    );
    let mut record = done["call"].clone();
    record["role"] = json!("tool");
    record["result"] = json!({"status":"ready"});
    if let Some(state) = state {
        record["continuation"] = state;
    }
    request["messages"].as_array_mut().unwrap().push(record);
    request
}

#[tokio::test]
async fn each_native_provider_receives_a_picture_and_its_own_tool_result_without_fallback() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    for kind in ["openai", "anthropic", "gemini"] {
        let request = native_turn(&workshop, &admin, kind).await;
        assert_eq!(
            workshop.events(&admin, &request).await,
            [json!({"type":"error","code":"usage_limit"})],
            "{kind}"
        );
    }
    assert!(chat.requests().is_empty());
}

#[tokio::test]
async fn final_text_and_stop_in_one_gemini_event_do_not_need_another_frame() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let (status, saved) = workshop
        .add(&admin, json!({"kind":"gemini","key":KEY}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        workshop.events(&admin, &turn(&saved)).await,
        [
            json!({"type":"text","text":"Radius: 3 mm"}),
            json!({"type":"done","call":null,"usage":null}),
        ]
    );
    assert!(chat.requests().is_empty());
}

#[tokio::test]
async fn a_continuation_cannot_follow_a_model_change_or_another_connection() {
    let db = common::database().await;
    let (workshop, admin, chat) = local(&db).await;
    let original = native_turn(&workshop, &admin, "openai").await;
    let mut switched = original.clone();
    switched["model"] = json!("different");
    workshop.invalid(&admin, &switched).await;
    let mut switched = turn(&chat.saved);
    switched["messages"] = original["messages"].clone();
    workshop.invalid(&admin, &switched).await;
    assert!(chat.requests().is_empty());
    let mut tampered = original.clone();
    tampered["messages"][1]["id"] = json!("other");
    workshop.invalid(&admin, &tampered).await;
    tampered = original.clone();
    tampered["messages"][1]["name"] = json!("cad_measure");
    workshop.invalid(&admin, &tampered).await;
    tampered["messages"][1]["continuation"] = json!("malformed");
    workshop.invalid(&admin, &tampered).await;
    assert_eq!(
        workshop.events(&admin, &original).await,
        [json!({"type":"error","code":"usage_limit"})]
    );
}

#[tokio::test]
async fn replacing_a_key_does_not_transfer_private_history_to_the_new_connection_revision() {
    let db = common::database().await;
    let workshop = Workshop::new(&db, settings_key()).await;
    let admin = workshop.person("Grace").await;
    let mut request = native_turn(&workshop, &admin, "openai").await;
    let (status, updated) = workshop
        .change(
            &admin,
            &request["provider"],
            json!({"kind":"openai","key":KEY}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    request["revision"] = updated["updated_at"].clone();
    workshop.invalid(&admin, &request).await;
}

#[tokio::test]
async fn cancelling_a_native_turn_disconnects_before_any_tool_is_released() {
    let db = common::database().await;
    let (send, receive) = mpsc::channel(1);
    let upstream = std::sync::Arc::new(std::sync::Mutex::new(Some(receive)));
    let mock = axum::Router::new()
        .route("/v1/models", axum::routing::get(crate::fake::models))
        .route(
            "/v1/responses",
            post(move |headers: HeaderMap| async move {
                assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {KEY}"));
                let receive = upstream.lock().unwrap().take().expect("one request");
                let chunks = futures::stream::unfold(receive, |mut receive| async move {
                    let data = receive.recv().await?;
                    Some((Ok::<_, Infallible>(data), receive))
                });
                stream(Body::from_stream(chunks))
            }),
        );
    let server = common::serve_fake(mock).await;
    let workshop = Workshop::with_provider(&db, settings_key(), server).await;
    let admin = workshop.person("Grace").await;
    let (status, saved) = workshop
        .add(&admin, json!({"kind":"openai","key":KEY}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let delta = json!({"type":"response.output_text.delta","delta":"Checking"});
    send.try_send(format!("data: {delta}\n\n")).unwrap();
    let mut events = workshop.open_turn(&admin, &turn(&saved)).await;
    assert_eq!(
        events.next().await,
        Some(json!({"type":"text","text":"Checking"}))
    );
    assert!(!send.is_closed());
    drop(events);
    tokio::time::timeout(Duration::from_secs(5), send.closed())
        .await
        .expect("provider disconnected");
}
