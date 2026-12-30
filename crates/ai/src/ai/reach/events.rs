//! Server-sent data can span HTTP chunks and several lines. Only a blank
//! line dispatches an event; an EOF is not an event or a successful finish.

use axum::body::Bytes;
use reqwest::Response;
use reqwest::StatusCode;
use reqwest::header::CONTENT_TYPE;
use reqwest::header::HeaderMap;
use serde_json::Value;

use super::Answer;
use super::Destination;
use super::Failure;
use super::pinned_client;
use super::unreached;

/// Pin the same network destination used for discovery, before the final
/// authorization check. A streamed POST is never redirected or replayed.
pub(in crate::ai) async fn prepare(
    to: Destination<'_>,
    headers: HeaderMap,
    body: &Value,
) -> Result<reqwest::RequestBuilder, Failure> {
    let url = url::Url::parse(to.url).map_err(|_invalid_url| Failure::Unreachable)?;
    let client = pinned_client(&url, to.network).await?;
    Ok(client.post(url).headers(headers).json(body))
}

/// Whether the answer is a stream of events.
pub fn streamed(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .and_then(|kind| kind.split(';').next())
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("text/event-stream"))
}

/// The Responses API includes the whole answer in its terminal event. Do
/// not retain prior deltas or wait for the provider to close the stream.
///
/// # Errors
/// Returns a failure on transport errors, oversized replies, malformed
/// events or a stream that ends without a complete provider result.
pub async fn answer(response: Response, most_bytes: usize) -> Result<Answer, Failure> {
    let mut events = Events::new(response, most_bytes);
    loop {
        let data = events.next().await?;
        let event = serde_json::from_str(&data).map_err(|_invalid_json| Failure::Reply)?;
        if let Some(answer) = ending(event)? {
            return Ok(answer);
        }
    }
}

fn ending(mut event: Value) -> Result<Option<Answer>, Failure> {
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .ok_or(Failure::Reply)?;
    let status = match kind {
        "response.completed" => StatusCode::OK,
        "response.failed" | "error" => StatusCode::BAD_GATEWAY,
        "response.incomplete" => return Err(Failure::Reply),
        _ => return Ok(None),
    };
    let body = if kind == "error" {
        event
    } else {
        event
            .get_mut("response")
            .filter(|v| v.is_object())
            .ok_or(Failure::Reply)?
            .take()
    };
    Ok(Some(Answer { status, body }))
}

/// Pull one event at a time. Only this reader owns the upstream response;
/// cancelling its caller drops the connection, with no detached reader.
pub(in crate::ai) struct Events {
    response: Response,
    remaining: usize,
    chunk: Bytes,
    decoder: Decoder,
}

impl Events {
    pub(in crate::ai) fn new(response: Response, most_bytes: usize) -> Self {
        Self {
            response,
            remaining: most_bytes,
            chunk: Bytes::new(),
            decoder: Decoder::default(),
        }
    }

    pub(in crate::ai) async fn next(&mut self) -> Result<String, Failure> {
        loop {
            if let Some(data) = self.decoder.consume(&mut self.chunk)? {
                return Ok(data);
            }
            self.chunk = self
                .response
                .chunk()
                .await
                .map_err(unreached::request)?
                .ok_or(Failure::Reply)?;
            self.remaining = self
                .remaining
                .checked_sub(self.chunk.len())
                .ok_or(Failure::Answer)?;
        }
    }
}

#[derive(Default)]
struct Decoder {
    line: Vec<u8>,
    data: String,
    started: bool,
    after_cr: bool,
}

impl Decoder {
    fn consume(&mut self, chunk: &mut Bytes) -> Result<Option<String>, Failure> {
        for (index, &byte) in chunk.iter().enumerate() {
            if let Some(data) = self.push(byte)? {
                *chunk = chunk.slice(index + 1..);
                return Ok(Some(data));
            }
        }
        *chunk = Bytes::new();
        Ok(None)
    }

    fn push(&mut self, byte: u8) -> Result<Option<String>, Failure> {
        // A bare CR ends a line immediately, even at the end of a chunk.
        let after_cr = std::mem::replace(&mut self.after_cr, byte == b'\r');
        match byte {
            b'\n' if after_cr => return Ok(None),
            b'\r' | b'\n' => {}
            _ => {
                self.line.push(byte);
                return Ok(None);
            }
        }
        let mut line = std::str::from_utf8(&self.line).map_err(|_invalid_utf8| Failure::Reply)?;
        if !self.started {
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
            self.started = true;
        }
        let event = if line.is_empty() {
            self.data.pop().map(|_| std::mem::take(&mut self.data))
        } else {
            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            if field == "data" {
                self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
                self.data.push('\n');
            }
            None
        };
        self.line.clear();
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    async fn ended(body: &[u8]) -> Result<Answer, Failure> {
        let response = axum::http::Response::new(body.to_vec());
        answer(response.into(), body.len()).await
    }

    #[tokio::test]
    async fn a_completed_stream_answers_its_response() {
        let body = "event: response.created\ndata: {\"type\":\"response.created\"}\n\n\
event: response.completed\r\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\"}}\r\n\r\n\
data: [DONE]\n\n";
        let answer = ended(body.as_bytes()).await.expect("answer");
        assert_eq!(answer.status, StatusCode::OK);
        assert_eq!(answer.body, json!({ "id": "r" }));
    }

    #[tokio::test]
    async fn a_failed_stream_answers_why_as_a_failure() {
        let failed = "data: {\"type\":\"response.failed\",\"response\":{\"error\":\
{\"code\":\"subscription_sharing_usage_limit_exceeded\"}}}\n\n";
        let answer = ended(failed.as_bytes()).await.expect("answer");
        assert_eq!(answer.status, StatusCode::BAD_GATEWAY);
        assert_eq!(
            answer.body.pointer("/error/code"),
            Some(&json!("subscription_sharing_usage_limit_exceeded"))
        );
        let error = ended(b"data: {\"type\":\"error\",\"code\":\"x\"}\n\n")
            .await
            .expect("answer");
        assert_eq!(error.body["code"], "x");
    }

    #[tokio::test]
    async fn a_stream_that_stops_short_is_no_answer() {
        let bare = "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\"}}\r\r";
        assert_eq!(
            ended(bare.as_bytes()).await.expect("answer").body,
            json!({ "id": "r" })
        );
        let incomplete = "data: {\"type\":\"response.incomplete\",\"response\":{}}\n\n";
        for body in ["", "data: {\"type\":\"response.created\"}\n\n", incomplete] {
            assert_eq!(
                ended(body.as_bytes()).await.err(),
                Some(Failure::Reply),
                "{body}"
            );
        }
        assert_eq!(
            ended(&[0xff, 0xfe, b'\n']).await.err(),
            Some(Failure::Reply)
        );
    }

    #[test]
    fn only_the_event_stream_media_type_selects_streaming() {
        assert!(!streamed(&HeaderMap::new()));
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, "text/event-streaming".parse().expect("value"));
        assert!(!streamed(&headers));
        headers.insert(
            CONTENT_TYPE,
            "Text/Event-Stream; charset=UTF-8".parse().expect("value"),
        );
        assert!(streamed(&headers));
    }

    #[test]
    fn a_multiline_delta_survives_one_byte_at_a_time() {
        let mut decoder = Decoder::default();
        let data = "\u{feff}: keep-alive\r\n\r\nevent: delta\r\ndata: {\"type\":\"delta\",\r\ndata: \"text\":\"Ø 6 mm\"}\r\n\r\n";
        let events: Vec<_> = data
            .bytes()
            .filter_map(|byte| decoder.push(byte).expect("valid byte"))
            .map(|data| serde_json::from_str::<Value>(&data).expect("event data"))
            .collect();
        assert_eq!(events, [json!({"type": "delta", "text": "Ø 6 mm"})]);
    }
}

#[cfg(test)]
mod stream_tests;
