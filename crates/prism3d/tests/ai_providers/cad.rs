//! A CAD turn uses only the caller's explicit connection and context (ADR 0027/0033).

#[path = "cad/admission.rs"]
mod admission;
#[path = "cad/native.rs"]
pub(crate) mod native;
#[path = "cad/provider.rs"]
mod provider;
#[path = "cad/streaming.rs"]
mod streaming;

use std::time::Duration;

use reqwest::{Response, StatusCode, header};
use serde_json::{Value, json};

use crate::{KEY, Workshop, common, settings_key};
use provider::{Chat, DONE, chunk, complete, finish, stream, text};

// A 1 x 1 PNG, encoded locally rather than fetched from an image URL.
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async fn local(db: &common::Database) -> (Workshop, String, Chat) {
    let workshop = Workshop::new(db, settings_key()).await;
    let admin = workshop.person("Grace").await;
    let chat = Chat::connect(&workshop, &admin, None).await;
    (workshop, admin, chat)
}

fn turn(provider: &Value) -> Value {
    json!({
        "provider": provider["id"], "revision": provider["updated_at"], "model": "drawing-7",
        "messages": [{"role": "user", "text": "Measure the hole", "images": []}]
    })
}

fn tool() -> Value {
    json!({"role": "tool", "id": "call_6", "name": "cad_measure",
           "arguments": {"edge": 2}, "result": {"diameter": 6}})
}

fn expected_text() -> [Value; 2] {
    [
        json!({"type": "text", "text": "Ø 6 mm"}),
        json!({"type": "done", "call": null, "usage": null}),
    ]
}

impl Workshop {
    fn cad_request(&self, cookie: &str) -> reqwest::RequestBuilder {
        common::client()
            .post(self.url.replace("/providers", "/cad/turn"))
            .header(header::COOKIE, cookie)
            .timeout(Duration::from_secs(10))
    }

    async fn open_turn(&self, cookie: &str, turn: &Value) -> Events {
        let response = self.cad_request(cookie).json(turn).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/event-stream"
        );
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        Events {
            response,
            buffered: Vec::new(),
        }
    }

    async fn events(&self, cookie: &str, turn: &Value) -> Vec<Value> {
        self.open_turn(cookie, turn).await.remaining().await
    }
}

struct Events {
    response: Response,
    buffered: Vec<u8>,
}

impl Events {
    /// HTTP chunks need not coincide with complete UTF-8 lines.
    async fn line(&mut self) -> Option<String> {
        loop {
            if let Some(end) = self.buffered.iter().position(|byte| *byte == b'\n') {
                return Some(String::from_utf8(self.buffered.drain(..=end).collect()).unwrap());
            }
            let Some(bytes) = self.response.chunk().await.unwrap() else {
                assert!(self.buffered.is_empty(), "unfinished SSE line");
                return None;
            };
            self.buffered.extend_from_slice(&bytes);
        }
    }

    async fn next(&mut self) -> Option<Value> {
        let mut data = None;
        while let Some(line) = self.line().await {
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() && data.is_some() {
                return data;
            }
            if let Some(payload) = line.strip_prefix("data:") {
                assert_eq!(data, None, "one JSON data line per event");
                data = Some(serde_json::from_str(payload).expect("JSON event"));
            }
        }
        assert_eq!(data, None, "unfinished SSE event");
        None
    }

    async fn remaining(mut self) -> Vec<Value> {
        let mut events = Vec::new();
        while let Some(event) = self.next().await {
            events.push(event);
        }
        events
    }
}

/// xAI echoes the selected model and splits the proposal across two deltas.
pub(super) fn xai(body: &Value) -> axum::response::Response {
    let selected = text(body["model"].as_str().expect("explicit model"));
    let start = chunk(
        json!({"tool_calls": [{
            "index": 0, "id": "call_9", "type": "function",
            "function": {"name": "cad_command", "arguments": "{\"radius\":"}
        }]}),
        None,
    );
    let end = chunk(
        json!({"tool_calls": [
            {"index": 0, "function": {"arguments": "3}"}}
        ]}),
        None,
    );
    let usage = json!({"choices": [], "usage": {
        "prompt_tokens": 47, "completion_tokens": 9, "total_tokens": 56
    }, "system_fingerprint": KEY});
    let finished = finish("tool_calls");
    stream(format!(
        "{selected}{start}{end}{finished}data: {usage}\n\n{DONE}"
    ))
}

#[tokio::test]
async fn private_xai_returns_only_the_complete_proposal_and_usage_not_provider_metadata_or_keys() {
    let db = common::database().await;
    let (workshop, admin, other) = local(&db).await;
    let (status, saved) = workshop
        .add(&admin, json!({"kind": "xai", "key": KEY}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let mut request = turn(&saved);
    request["model"] = json!("grok-drawing");
    assert_eq!(
        workshop.events(&admin, &request).await,
        [
            json!({"type": "text", "text": "grok-drawing"}),
            json!({"type": "done", "call": {
                "id": "call_9", "name": "cad_command", "arguments": {"radius": 3}
            }, "usage": {"input_tokens": 47, "output_tokens": 9}}),
        ]
    );
    assert!(other.requests().is_empty());
}

#[tokio::test]
async fn a_user_selects_the_shared_model_without_sending_credentials_or_refetching_models() {
    let db = common::database().await;
    let (workshop, _, chat) = local(&db).await;
    let user = common::session_cookie(&db.host_pool, workshop.provider).await;
    let private = Chat::connect(&workshop, &user, Some(KEY)).await;
    let invoice = json!({"preferred": {"provider": private.saved["id"], "model": "gpt-5"}});
    assert_eq!(
        workshop.invoice_models(&user, Some(invoice)).await.0,
        StatusCode::OK
    );
    chat.answer(complete());
    assert_eq!(
        workshop.events(&user, &turn(&chat.saved)).await,
        expected_text()
    );
    assert!(private.requests().is_empty());
    assert_eq!(chat.model_lists(), 1, "only the connection check");
    let [(headers, body)]: [_; 1] = chat.requests().try_into().expect("one explicit request");
    assert!(!headers.contains_key(header::AUTHORIZATION));
    assert!(!headers.contains_key(header::COOKIE));
    assert_eq!(body["model"], "drawing-7");
    assert_eq!(body["stream"], true);
}

#[tokio::test]
async fn the_keyed_compatible_chat_receives_local_pictures_and_completed_tool_history() {
    let db = common::database().await;
    let workshop = Workshop::new(&db, settings_key()).await;
    let user = common::session_cookie(&db.host_pool, workshop.provider).await;
    let chat = Chat::connect(&workshop, &user, Some(KEY)).await;
    let mut request = turn(&chat.saved);
    request["messages"] = json!([
        {"role": "user", "text": "Hole", "images": [{"media_type": "image/png", "data": PNG}]},
        {"role": "assistant", "text": "Measuring"},
        tool()
    ]);
    chat.answer(complete());
    assert_eq!(workshop.events(&user, &request).await, expected_text());
    let [(headers, body)]: [_; 1] = chat.requests().try_into().expect("one explicit request");
    assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {KEY}"));
    assert!(!headers.contains_key(header::COOKIE));
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 5);
    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[1]["role"], "user");
    assert_eq!(
        messages[1]["content"][0],
        json!({"type": "text", "text": "Hole"})
    );
    assert_eq!(messages[1]["content"][1]["type"], "image_url");
    assert_eq!(
        messages[1]["content"][1]["image_url"]["url"],
        format!("data:image/png;base64,{PNG}")
    );
    assert_eq!(
        messages[2],
        json!({"role": "assistant", "content": "Measuring"})
    );
    assert_eq!(messages[3]["role"], "assistant");
    let call = &messages[3]["tool_calls"][0];
    assert_eq!(call["id"], "call_6");
    assert_eq!(call["type"], "function");
    assert_eq!(call["function"]["name"], "cad_measure");
    let parse = |value: &Value| serde_json::from_str::<Value>(value.as_str().unwrap()).unwrap();
    assert_eq!(parse(&call["function"]["arguments"]), json!({"edge": 2}));
    assert_eq!(messages[4]["role"], "tool");
    assert_eq!(messages[4]["tool_call_id"], "call_6");
    assert_eq!(parse(&messages[4]["content"]), json!({"diameter": 6}));
    let mut tools: Vec<_> = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| {
            assert_eq!(tool["type"], "function");
            assert_eq!(tool["function"]["parameters"]["type"], "object");
            tool["function"]["name"].as_str().unwrap()
        })
        .collect();
    tools.sort_unstable();
    assert_eq!(tools, ["cad_command", "cad_measure", "cad_view"]);
}
