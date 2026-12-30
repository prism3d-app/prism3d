//! Each compatible server belongs to one test. Keep the requests at the network
//! boundary so a wrong destination, a retry or a leaked cookie is observable.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};

use crate::{Workshop, common, compatible, fake};

#[derive(Default)]
struct Exchange {
    models: usize,
    requests: Vec<(HeaderMap, Value)>,
    answers: VecDeque<Response>,
}

pub(super) struct Chat {
    pub(super) saved: Value,
    exchange: Arc<Mutex<Exchange>>,
}

impl Chat {
    pub(super) async fn connect(workshop: &Workshop, cookie: &str, key: Option<&str>) -> Self {
        let exchange = Arc::new(Mutex::new(Exchange::default()));
        let models = exchange.clone();
        let chat = exchange.clone();
        let router = Router::new()
            .route(
                "/local/v1/models",
                get(move |headers: HeaderMap| async move {
                    models.lock().unwrap().models += 1;
                    fake::models(headers).await
                }),
            )
            .route(
                "/local/v1/chat/completions",
                post(
                    move |headers: HeaderMap, Json(body): Json<Value>| async move {
                        let mut exchange = chat.lock().unwrap();
                        exchange.requests.push((headers, body));
                        exchange
                            .answers
                            .pop_front()
                            .unwrap_or_else(|| StatusCode::SERVICE_UNAVAILABLE.into_response())
                    },
                ),
            );
        let host = common::serve_fake(router).await;
        let form = compatible(&format!("http://{host}/local/v1"), Some(&host), key);
        let (status, saved) = workshop.add(cookie, form).await;
        assert_eq!(status, StatusCode::CREATED, "{saved}");
        Self { saved, exchange }
    }

    pub(super) fn answer(&self, response: Response) {
        self.exchange.lock().unwrap().answers.push_back(response);
    }

    pub(super) fn requests(&self) -> Vec<(HeaderMap, Value)> {
        std::mem::take(&mut self.exchange.lock().unwrap().requests)
    }

    pub(super) fn model_lists(&self) -> usize {
        self.exchange.lock().unwrap().models
    }
}

pub(super) fn stream(body: impl Into<Body>) -> Response {
    let body: Body = body.into();
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

pub(super) fn chunk(delta: Value, finish: Option<&str>) -> String {
    let data = json!({
        "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]
    });
    format!("data: {data}\n\n")
}

pub(super) fn text(content: &str) -> String {
    chunk(json!({"content": content}), None)
}

pub(super) fn finish(reason: &str) -> String {
    chunk(json!({}), Some(reason))
}

pub(super) const DONE: &str = "data: [DONE]\n\n";

pub(super) fn complete() -> Response {
    stream(format!("{}{}{DONE}", text("Ø 6 mm"), finish("stop")))
}
