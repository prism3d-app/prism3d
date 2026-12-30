//! Gemini returns whole function calls in parts, but only STOP commits a candidate.

use std::collections::HashMap;

use serde_json::{Value, json};
use uuid::Uuid;

use super::input::{Image, Message, Turn, instructions, tools};
use super::{Call, INVALID, MAX_FIELD, Update, Usage, call, unique_json};

/// Build a streamGenerateContent request from validated browser history.
pub(super) fn body(turn: &Turn, opened: &HashMap<String, Value>) -> Value {
    let declarations: Vec<_> = tools()
        .into_iter()
        .map(|tool| {
            let function = &tool["function"];
            json!({
                "name":function["name"], "description":function["description"],
                "parametersJsonSchema":function["parameters"]
            })
        })
        .collect();
    let mut request = json!({
        "systemInstruction":{"parts":[{"text":instructions()}]},
        "tools":[{"functionDeclarations":declarations}]
    });
    let mut contents = Vec::new();
    for message in &turn.messages {
        match message {
            Message::User { text, images } => {
                let mut parts = vec![json!({"text":text})];
                parts.extend(images.iter().map(inline));
                let mut user = json!({"role":"user"});
                user["parts"] = Value::Array(parts);
                contents.push(user);
            }
            Message::Assistant { text } => {
                contents.push(json!({"role":"model", "parts":[{"text":text}]}));
            }
            Message::Tool {
                id,
                name,
                arguments,
                result,
                ..
            } => {
                let mut part = json!({"functionCall":{"name":name, "args":arguments}});
                let mut reply = json!({"functionResponse":{"name":name, "response":result}});
                if let Some(state) = opened.get(id) {
                    restore(state, &mut part, &mut reply);
                }
                contents.push(json!({"role":"model", "parts":[part]}));
                contents.push(json!({"role":"user", "parts":[reply]}));
            }
        }
    }
    request["contents"] = Value::Array(contents);
    request
}

fn inline(image: &Image) -> Value {
    let (mime, data) = match image {
        Image::Png { data } => ("image/png", data),
        Image::Jpeg { data } => ("image/jpeg", data),
    };
    json!({"inlineData":{"mimeType":mime, "data":data}})
}

// A browser correlation id is not evidence that Gemini supplied an id.
fn restore(state: &Value, part: &mut Value, reply: &mut Value) {
    if let Some(id) = state.get("id") {
        part["functionCall"]["id"] = id.clone();
        reply["functionResponse"]["id"] = id.clone();
    }
    if let Some(signature) = state.get("thoughtSignature") {
        part["thoughtSignature"] = signature.clone();
    }
}

/// One SSE stream. Keep provider state separate from serializable public updates.
#[derive(Default)]
pub(super) struct Gemini {
    phase: Phase,
    text_bytes: usize,
    has_words: bool,
    call: Option<Call>,
    private: Option<Value>,
    usage: Option<Usage>,
    terminal: Option<Update>,
}

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    Reading,
    Failed,
    Complete,
}

impl Gemini {
    /// Consume one complete SSE data field.
    ///
    /// # Errors
    /// Any malformed or unsuccessful event permanently invalidates the proposal.
    pub(super) fn accept(&mut self, data: &str) -> Result<Option<Update>, &'static str> {
        if self.phase != Phase::Reading {
            return Err(INVALID);
        }
        self.phase = Phase::Failed;
        let event = unique_json(data).map_err(|_invalid_json| INVALID)?;
        let text = self.read(&event)?;
        self.phase = if self.terminal.is_some() {
            Phase::Complete
        } else {
            Phase::Reading
        };
        if text.is_empty() {
            return Ok(self.pending());
        }
        Ok(Some(Update::Text { text }))
    }

    fn read(&mut self, event: &Value) -> Result<String, &'static str> {
        check_event(event)?;
        if let Some(metadata) = event.get("usageMetadata") {
            self.usage = usage(metadata)?;
        }
        let Some(candidate) = candidate(event)? else {
            return Ok(String::new());
        };
        let stop = stopped(candidate)?;
        let mut text = String::new();
        for part in parts(candidate, stop)? {
            self.part(part, &mut text)?;
        }
        if stop {
            self.finish()?;
        }
        Ok(text)
    }

    /// Drain a STOP that shared its frame with public text before reading again.
    pub(super) fn pending(&mut self) -> Option<Update> {
        self.terminal.take()
    }

    /// Take only the completed call's private replay material for sealing.
    pub(super) fn continuation(&mut self) -> Option<Value> {
        if self.phase == Phase::Complete && self.terminal.is_none() {
            return self.private.take();
        }
        None
    }

    fn finish(&mut self) -> Result<(), &'static str> {
        if !self.has_words && self.call.is_none() {
            return Err(INVALID);
        }
        self.terminal = Some(Update::Done {
            call: self.call.take(),
            usage: self.usage.take(),
        });
        Ok(())
    }

    fn part(&mut self, part: &Value, text: &mut String) -> Result<(), &'static str> {
        only_keys(
            part,
            &["text", "functionCall", "thought", "thoughtSignature"],
        )?;
        let thought = flag(part, "thought")?;
        let signature = signature(part)?;
        match (part.get("text"), part.get("functionCall")) {
            (None, None) if signature.is_some() => Ok(()),
            (Some(Value::String(_)), None) if thought => Ok(()),
            (Some(Value::String(fragment)), None) => {
                self.text_bytes = self.text_bytes.saturating_add(fragment.len());
                if self.text_bytes > MAX_FIELD {
                    return Err(INVALID);
                }
                self.has_words |= !fragment.trim().is_empty();
                text.push_str(fragment);
                Ok(())
            }
            (None, Some(function)) if !thought && self.call.is_none() => {
                self.propose(function, signature)
            }
            _ => Err(INVALID),
        }
    }

    fn propose(&mut self, function: &Value, signature: Option<&Value>) -> Result<(), &'static str> {
        // Argument streaming is not enabled. Never infer the remainder of partialArgs.
        only_keys(function, &["id", "name", "args", "willContinue"])?;
        if flag(function, "willContinue")? {
            return Err(INVALID);
        }
        let mut state = json!({});
        let id = match function.get("id") {
            Some(Value::String(id)) => {
                state["id"] = json!(id);
                id.clone()
            }
            None => Uuid::new_v4().to_string(),
            _ => return Err(INVALID),
        };
        let name = function["name"].as_str().ok_or(INVALID)?;
        let arguments = match function.get("args") {
            Some(value) => value.to_string(),
            None if name == "cad_view" => "{}".into(),
            None => return Err(INVALID),
        };
        self.call = Some(call(id, name.to_owned(), &arguments)?);
        if let Some(signature) = signature {
            state["thoughtSignature"] = signature.clone();
        }
        if function.get("id").is_some() || signature.is_some() {
            self.private = Some(state);
        }
        Ok(())
    }
}

fn only_keys(value: &Value, allowed: &[&str]) -> Result<(), &'static str> {
    let object = value.as_object().ok_or(INVALID)?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(INVALID);
    }
    Ok(())
}

fn parts(candidate: &Value, stop: bool) -> Result<&[Value], &'static str> {
    if let Some(content) = candidate.get("content") {
        only_keys(content, &["role", "parts"])?;
        if content.get("role").is_some_and(|role| role != "model") {
            return Err(INVALID);
        }
        if let Some(parts) = content.get("parts") {
            return parts.as_array().map(Vec::as_slice).ok_or(INVALID);
        }
    }
    if stop { Ok(&[]) } else { Err(INVALID) }
}

fn flag(value: &Value, key: &str) -> Result<bool, &'static str> {
    match value.get(key) {
        None => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        _ => Err(INVALID),
    }
}

fn signature(part: &Value) -> Result<Option<&Value>, &'static str> {
    let Some(value) = part.get("thoughtSignature") else {
        return Ok(None);
    };
    let signature = value.as_str().ok_or(INVALID)?;
    if signature.is_empty()
        || signature.len() > MAX_FIELD
        || !signature.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(INVALID);
    }
    Ok(Some(value))
}

fn check_event(event: &Value) -> Result<(), &'static str> {
    if let Some(error) = event.get("error") {
        return Err(provider_error(error));
    }
    if let Some(feedback) = event.get("promptFeedback") {
        if feedback.get("blockReason").is_some() {
            return Err("refused");
        }
        safety(feedback)?;
    }
    Ok(())
}

fn safety(value: &Value) -> Result<(), &'static str> {
    if !value.is_object() {
        return Err(INVALID);
    }
    let Some(ratings) = value.get("safetyRatings") else {
        return Ok(());
    };
    for rating in ratings.as_array().ok_or(INVALID)? {
        if !rating.is_object() {
            return Err(INVALID);
        }
        if flag(rating, "blocked")? {
            return Err("refused");
        }
    }
    Ok(())
}

fn candidate(event: &Value) -> Result<Option<&Value>, &'static str> {
    let candidates = match event.get("candidates") {
        Some(Value::Array(items)) => items.as_slice(),
        None => &[],
        _ => return Err(INVALID),
    };
    match candidates {
        [one] => {
            if one.get("index").is_some_and(|index| index != 0) {
                return Err(INVALID);
            }
            safety(one)?;
            Ok(Some(one))
        }
        [] if event.get("usageMetadata").is_some() || event.get("promptFeedback").is_some() => {
            Ok(None)
        }
        _ => Err(INVALID),
    }
}

fn stopped(candidate: &Value) -> Result<bool, &'static str> {
    let Some(reason) = candidate.get("finishReason") else {
        return Ok(false);
    };
    match reason.as_str() {
        Some("STOP") => Ok(true),
        Some("MAX_TOKENS") => Err("usage_limit"),
        Some(
            "SAFETY"
            | "RECITATION"
            | "BLOCKLIST"
            | "PROHIBITED_CONTENT"
            | "SPII"
            | "IMAGE_SAFETY"
            | "IMAGE_PROHIBITED_CONTENT"
            | "IMAGE_RECITATION",
        ) => Err("refused"),
        _ => Err(INVALID),
    }
}

// Snapshots are cumulative. Gemini accounts for generated thinking tokens separately.
fn usage(metadata: &Value) -> Result<Option<Usage>, &'static str> {
    let input_tokens = metadata["promptTokenCount"].as_u64().ok_or(INVALID)?;
    let thoughts = match metadata.get("thoughtsTokenCount") {
        None => 0,
        Some(count) => count.as_u64().ok_or(INVALID)?,
    };
    let Some(count) = metadata.get("candidatesTokenCount") else {
        return Ok(None);
    };
    let output_tokens = count
        .as_u64()
        .ok_or(INVALID)?
        .checked_add(thoughts)
        .ok_or(INVALID)?;
    Ok(Some(Usage {
        input_tokens,
        output_tokens,
    }))
}

pub(super) fn invalid_key(error: &Value) -> bool {
    error["details"].as_array().is_some_and(|details| {
        details
            .iter()
            .any(|detail| detail["reason"] == "API_KEY_INVALID")
    })
}

fn provider_error(error: &Value) -> &'static str {
    if invalid_key(error) {
        return "key_refused";
    }
    match (error["status"].as_str(), error["code"].as_u64()) {
        (Some("RESOURCE_EXHAUSTED"), _) | (_, Some(429)) => "usage_limit",
        (Some("UNAUTHENTICATED" | "PERMISSION_DENIED"), _) | (_, Some(401 | 403)) => "key_refused",
        (Some("UNSUPPORTED_TOOLS"), _) => "unsupported_tools",
        (Some("UNSUPPORTED_IMAGES"), _) => "unsupported_images",
        (Some("UNSUPPORTED_STREAMING" | "UNIMPLEMENTED"), _) => "unsupported_streaming",
        _ => "provider_error",
    }
}

#[cfg(test)]
mod tests;
