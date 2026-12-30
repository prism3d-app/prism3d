//! OpenAI and ChatGPT share the unstored Responses protocol. Stream public
//! text, but take any proposal only from the complete terminal output.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::completions::unique_json;
use super::input::{Image, Message, Turn, compact, instructions, tools};
use super::{Call, INVALID, MAX_FIELD, Update, Usage};

/// Build a fresh request. Only the Host can supply opened continuation data.
pub(super) fn body(turn: &Turn, opened: &HashMap<String, Value>) -> Value {
    let mut input = Vec::new();
    for message in &turn.messages {
        match message {
            Message::User { text, images } => input.push(user(text, images)),
            Message::Assistant { text } => input.push(json!({"role":"assistant", "content":text})),
            Message::Tool {
                id,
                name,
                arguments,
                result,
                ..
            } => {
                replay(&mut input, opened.get(id));
                input.push(json!({
                    "type":"function_call", "call_id":id, "name":name,
                    "arguments":compact(arguments)
                }));
                input.push(json!({
                    "type":"function_call_output", "call_id":id, "output":compact(result)
                }));
            }
        }
    }
    let mut request = json!({
        "model":turn.model, "instructions":instructions(),
        "store":false, "stream":true, "include":["reasoning.encrypted_content"],
        "parallel_tool_calls":false
    });
    request["tools"] = Value::Array(tools().into_iter().map(function).collect());
    request["input"] = Value::Array(input);
    request
}

fn replay(input: &mut Vec<Value>, state: Option<&Value>) {
    if let Some(Value::Array(items)) = state {
        for encrypted in items.iter().filter_map(Value::as_str) {
            input.push(json!({"type":"reasoning", "summary":[], "encrypted_content":encrypted}));
        }
    }
}

fn function(mut tool: Value) -> Value {
    let mut definition = tool["function"].take();
    definition["type"] = json!("function");
    // Responses otherwise makes every optional CAD command field required.
    definition["strict"] = json!(false);
    definition
}

fn user(text: &str, images: &[Image]) -> Value {
    let mut content = vec![json!({"type":"input_text", "text":text})];
    for image in images {
        content.push(json!({"type":"input_image", "image_url":image.data_url()}));
    }
    let mut message = json!({"role":"user"});
    message["content"] = Value::Array(content);
    message
}

/// Failures in a Responses stream.
#[derive(thiserror::Error)]
pub(super) enum Error {
    #[error("invalid Responses stream")]
    Invalid,
    #[error("invalid Responses JSON")]
    Json(#[from] serde_json::Error),
    #[error("provider refused the request")]
    Refused,
    #[error("usage limit reached")]
    UsageLimit,
    #[error("plan not shared")]
    PlanNotShared,
    #[error("sign-in required")]
    SignInAgain,
    #[error("API key refused")]
    KeyRefused,
    #[error("tools not supported")]
    UnsupportedTools,
    #[error("streaming not supported")]
    UnsupportedStreaming,
    #[error("images not supported")]
    UnsupportedImages,
    #[error("provider failed")]
    Provider,
}

// A JSON cause can quote untrusted input. Only format the fixed description.
impl std::fmt::Debug for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl Error {
    /// Convert a parser failure to the public SSE code.
    pub(in crate::ai::cad) fn code(self) -> &'static str {
        match self {
            Self::Invalid | Self::Json(_) => INVALID,
            Self::Refused => "refused",
            Self::UsageLimit => "usage_limit",
            Self::PlanNotShared => "plan_not_shared",
            Self::SignInAgain => "sign_in_again",
            Self::KeyRefused => "key_refused",
            Self::UnsupportedTools => "unsupported_tools",
            Self::UnsupportedStreaming => "unsupported_streaming",
            Self::UnsupportedImages => "unsupported_images",
            Self::Provider => "provider_error",
        }
    }
}

/// State for a single Responses event stream.
#[derive(Default)]
pub(super) struct Responses {
    text_bytes: usize,
    has_words: bool,
    closed: bool,
    continuation: Option<Value>,
}

impl Responses {
    /// Consume one framed SSE data field.
    ///
    /// # Errors
    /// A provider failure or malformed response closes this stream.
    pub(super) fn accept(&mut self, data: &str) -> Result<Option<Update>, Error> {
        if self.closed {
            return Err(Error::Invalid);
        }
        self.closed = true;
        let event = unique_json(data)?;
        let kind = event["type"].as_str().ok_or(Error::Invalid)?;
        check_event(kind, &event)?;
        let update = match kind {
            "response.completed" => return self.complete(&event["response"]).map(Some),
            "response.output_text.delta" => {
                self.text(event["delta"].as_str().ok_or(Error::Invalid)?)?
            }
            // Argument deltas and even output_item.done are not a commitment.
            _ => None,
        };
        self.closed = false;
        Ok(update)
    }

    /// Take only the encrypted reasoning associated with a completed proposal.
    pub(super) fn continuation(&mut self) -> Option<Value> {
        self.continuation.take()
    }

    fn text(&mut self, delta: &str) -> Result<Option<Update>, Error> {
        self.text_bytes = self.text_bytes.saturating_add(delta.len());
        if self.text_bytes > MAX_FIELD {
            return Err(Error::Invalid);
        }
        self.has_words |= !delta.trim().is_empty();
        Ok((!delta.is_empty()).then(|| Update::Text {
            text: delta.to_owned(),
        }))
    }

    fn complete(&mut self, response: &Value) -> Result<Update, Error> {
        if response["status"] != "completed" || !response["incomplete_details"].is_null() {
            return Err(Error::Invalid);
        }
        let output = response["output"].as_array().ok_or(Error::Invalid)?;
        let usage = usage(&response["usage"])?;
        let call = proposal(output)?;
        if call.is_some() {
            self.continuation = continuation(output)?;
        } else if !self.has_words {
            return Err(Error::Invalid);
        }
        Ok(Update::Done { call, usage })
    }
}

fn usage(tokens: &Value) -> Result<Option<Usage>, Error> {
    if tokens.is_null() {
        return Ok(None);
    }
    Ok(Some(Usage {
        input_tokens: tokens["input_tokens"].as_u64().ok_or(Error::Invalid)?,
        output_tokens: tokens["output_tokens"].as_u64().ok_or(Error::Invalid)?,
    }))
}

fn proposal(output: &[Value]) -> Result<Option<Call>, Error> {
    let mut call = None;
    for item in output {
        if item
            .get("status")
            .is_some_and(|status| status != "completed")
        {
            return Err(Error::Invalid);
        }
        match item["type"].as_str() {
            Some("reasoning") => {}
            Some("message") => check_message(item)?,
            Some("function_call") if call.is_none() => call = Some(function_call(item)?),
            Some("refusal") => return Err(Error::Refused),
            // A second proposal, hosted action or unrecognized output is not safe.
            _ => return Err(Error::Invalid),
        }
    }
    Ok(call)
}

fn function_call(item: &Value) -> Result<Call, Error> {
    super::parse_call(
        item["call_id"].as_str().ok_or(Error::Invalid)?.to_owned(),
        item["name"].as_str().ok_or(Error::Invalid)?.to_owned(),
        item["arguments"].as_str().ok_or(Error::Invalid)?,
    )
}

fn check_message(message: &Value) -> Result<(), Error> {
    if message.get("role").is_some_and(|role| role != "assistant") {
        return Err(Error::Invalid);
    }
    for part in message["content"].as_array().ok_or(Error::Invalid)? {
        match part["type"].as_str() {
            Some("output_text") if part["text"].is_string() => {}
            Some("refusal") => return Err(Error::Refused),
            _ => return Err(Error::Invalid),
        }
    }
    Ok(())
}

// Stateless replay needs the opaque payloads, not response IDs, reasoning
// summaries, plaintext content or any other provider-defined fields.
fn continuation(output: &[Value]) -> Result<Option<Value>, Error> {
    let mut encrypted = Vec::new();
    let mut bytes = 0usize;
    for item in output {
        if item["type"] != "reasoning" || item["encrypted_content"].is_null() {
            continue;
        }
        let value = item["encrypted_content"].as_str().ok_or(Error::Invalid)?;
        bytes = bytes.saturating_add(value.len());
        if value.is_empty() || bytes > MAX_FIELD {
            return Err(Error::Invalid);
        }
        encrypted.push(Value::from(value));
    }
    Ok((!encrypted.is_empty()).then_some(Value::Array(encrypted)))
}

fn check_event(kind: &str, event: &Value) -> Result<(), Error> {
    let response = &event["response"];
    for error in [&event["error"], &response["error"]] {
        if !error.is_null() {
            return Err(failure(error));
        }
    }
    match kind {
        "error" => Err(failure(event)),
        "response.failed" | "response.cancelled" => Err(failure(response)),
        "response.incomplete" => Err(incomplete(response)),
        "response.refusal.delta" | "response.refusal.done" => Err(Error::Refused),
        _ => check_item(event),
    }
}

fn check_item(event: &Value) -> Result<(), Error> {
    match event["item"]["type"].as_str() {
        Some("message") if event["type"] == "response.output_item.done" => {
            check_message(&event["item"])
        }
        Some("refusal") => Err(Error::Refused),
        _ if event["part"]["type"] == "refusal" => Err(Error::Refused),
        _ => Ok(()),
    }
}

fn incomplete(response: &Value) -> Error {
    match response["incomplete_details"]["reason"].as_str() {
        Some("max_output_tokens") => Error::UsageLimit,
        Some("content_filter") => Error::Refused,
        _ => Error::Invalid,
    }
}

fn failure(error: &Value) -> Error {
    let code = error
        .as_str()
        .or_else(|| error["code"].as_str())
        .or_else(|| error["type"].as_str());
    match code {
        Some("subscription_sharing_user_not_eligible") => Error::PlanNotShared,
        Some(
            "subscription_sharing_usage_limit_exceeded"
            | "usage_limit_reached"
            | "usage_limit"
            | "rate_limit_exceeded"
            | "insufficient_quota",
        ) => Error::UsageLimit,
        Some("token_expired" | "invalid_token" | "expired_token" | "unauthorized") => {
            Error::SignInAgain
        }
        Some("invalid_api_key" | "authentication_error") => Error::KeyRefused,
        Some("content_filter" | "content_policy_violation" | "refusal") => Error::Refused,
        _ => unsupported(code, error["param"].as_str()),
    }
}

fn unsupported(code: Option<&str>, param: Option<&str>) -> Error {
    match (code, param) {
        (Some("unsupported_tools"), _)
        | (_, Some("tools" | "tool_choice" | "parallel_tool_calls")) => Error::UnsupportedTools,
        (Some("unsupported_streaming"), _) | (_, Some("stream")) => Error::UnsupportedStreaming,
        (Some("unsupported_images"), _) | (_, Some("image" | "image_url" | "input_image")) => {
            Error::UnsupportedImages
        }
        _ => Error::Provider,
    }
}

#[cfg(test)]
mod tests;
