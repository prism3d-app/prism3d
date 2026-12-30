use std::time::Duration;

use reqwest::header::HeaderMap;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::timeout;

use super::super::{Destination, Failure, Network, Reach, Sending, read};
use super::Events;

const COMPLETE: &str = "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\"}}\n\n";

fn stream(body: &str) -> axum::http::Response<String> {
    axum::http::Response::builder()
        .header("content-type", "text/event-stream; charset=utf-8")
        .body(body.to_owned())
        .expect("event stream")
}

#[tokio::test]
async fn a_truncated_or_broken_event_cannot_supply_an_answer() {
    for data in [
        COMPLETE.trim_end(),
        &format!("data: {{\n\n{COMPLETE}"),
        &format!("data: [DONE]\n\n{COMPLETE}"),
        &format!("data: {{\"type\":\"response.failed\"}}\n\n{COMPLETE}"),
    ] {
        assert_eq!(
            read(stream(data).into(), 1024).await.err(),
            Some(Failure::Reply)
        );
    }
}

/// Leave the connection open after the event. The client must close its end,
/// whether the model finished or the caller cancelled a pending read.
async fn provider(listener: TcpListener, event: &str) {
    let (mut socket, _) = listener.accept().await.expect("connected");
    let mut received = Vec::new();
    while !received.ends_with(b"\r\n\r\n") {
        received.push(socket.read_u8().await.expect("request headers"));
    }
    socket
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
        .await
        .expect("stream headers");
    socket.write_all(event.as_bytes()).await.expect("event");
    assert_eq!(socket.read(&mut [0]).await.expect("client closed"), 0);
}

#[tokio::test]
async fn cancelling_after_a_delta_closes_the_open_provider_stream() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("fixture");
    let address = format!("http://{}/stream", listener.local_addr().expect("port"));
    let delta = "data: {\"type\":\"delta\",\"text\":\"Radius\"}\n\n";
    let client = async {
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("client")
            .get(address)
            .send()
            .await
            .expect("stream");
        let mut events = Events::new(response, delta.len());
        let data = events.next().await.expect("first event before EOF");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&data).expect("delta"),
            json!({"type":"delta","text":"Radius"})
        );
        drop(events);
    };
    timeout(Duration::from_secs(5), async {
        tokio::join!(provider(listener, delta), client)
    })
    .await
    .expect("client and upstream finished");
}

#[tokio::test]
async fn a_terminal_event_finishes_the_request_without_waiting_for_eof() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("fixture");
    let address = format!("http://{}/stream", listener.local_addr().expect("port"));
    let to = Destination {
        url: &address,
        network: Network::SharedLocal,
    };
    let reach = Reach::default();
    let exchange = async {
        let request = reach.ask(&to, HeaderMap::new(), Sending::Get);
        let (answer, ()) = tokio::join!(request, provider(listener, COMPLETE));
        assert_eq!(answer.expect("complete").body, json!({"id": "r"}));
    };
    timeout(Duration::from_secs(5), exchange)
        .await
        .expect("did not wait for provider EOF");
}

#[tokio::test]
async fn an_http_refusal_keeps_its_status_and_json_even_with_the_stream_header() {
    let mut response = stream(r#"{"detail":"no"}"#);
    *response.status_mut() = reqwest::StatusCode::UNAUTHORIZED;
    let answer = read(response.into(), 1024).await.expect("refusal");
    assert_eq!(answer.status, reqwest::StatusCode::UNAUTHORIZED);
    assert_eq!(answer.body, json!({"detail": "no"}));
}

#[tokio::test]
async fn the_stream_budget_includes_comments_and_nonterminal_events() {
    let body = format!(": ping\n\ndata: {{\"type\":\"response.created\"}}\n\n{COMPLETE}");
    assert_eq!(
        read(stream(&body).into(), body.len() - 1).await.err(),
        Some(Failure::Answer)
    );
    let accepted = read(stream(&body).into(), body.len())
        .await
        .expect("exact fit");
    assert_eq!(accepted.body, json!({"id": "r"}));
}
