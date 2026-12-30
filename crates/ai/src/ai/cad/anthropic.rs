//! Anthropic Messages. A stopped content block is not a completed message.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::input::{Image, Message, Turn, instructions, tools};
use super::{Call, INVALID, MAX_FIELD, Tool, Update, Usage, call, unique_json};
use tokens::Tokens;

mod tokens;

// Messages requires a ceiling. Leave room for reasoning and a grouped CAD command.
const MAX_TOKENS: u32 = 32_000;

/// Build a streaming request using only the Host's client tools and opened state.
pub(super) fn body(turn: &Turn, opened: &HashMap<String, Value>) -> Value {
    let definitions: Vec<_> = tools()
        .iter()
        .map(|tool| {
            let function = &tool["function"];
            json!({"name":function["name"], "description":function["description"],
                   "input_schema":function["parameters"]})
        })
        .collect();
    let mut messages = Vec::new();
    for message in &turn.messages {
        match message {
            Message::User { text, images } => {
                let mut content = vec![json!({"type":"text","text":text})];
                content.extend(images.iter().map(image));
                let mut user = json!({"role":"user"});
                user["content"] = Value::Array(content);
                messages.push(user);
            }
            Message::Assistant { text } => {
                messages.push(json!({"role":"assistant","content":text}))
            }
            Message::Tool {
                id,
                name,
                arguments,
                result,
                ..
            } => {
                let mut content = opened
                    .get(id)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                content.push(json!({"type":"tool_use","id":id,"name":name,"input":arguments}));
                messages.push(json!({"role":"assistant","content":content}));
                let result = serde_json::to_string(result).expect("tool results have string keys");
                messages.push(json!({"role":"user","content":[{
                    "type":"tool_result","tool_use_id":id,"content":result
                }]}));
            }
        }
    }
    let mut request = json!({
        "model":turn.model, "stream":true, "max_tokens":MAX_TOKENS, "system":instructions(),
        "tools":definitions, "tool_choice":{"type":"auto","disable_parallel_tool_use":true}
    });
    request["messages"] = Value::Array(messages);
    request
}

fn image(image: &Image) -> Value {
    let (media_type, data) = match image {
        Image::Png { data } => ("image/png", data),
        Image::Jpeg { data } => ("image/jpeg", data),
    };
    json!({"type":"image","source":{"type":"base64","media_type":media_type,"data":data}})
}

/// One provider message. Private blocks never pass through a text update.
#[derive(Default)]
pub(super) struct Anthropic {
    phase: Phase,
    index: u32,
    text_bytes: usize,
    has_words: bool,
    private: Vec<Value>,
    proposal: Option<Proposal>,
    tokens: Tokens,
}

#[derive(Default)]
enum Phase {
    #[default]
    Start,
    Reading(Option<Block>),
    Deltas,
    AwaitStop(Option<Call>),
    CompletedCall,
    Closed,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Event {
    MessageStart {
        message: Header,
    },
    ContentBlockStart {
        index: u32,
        content_block: Block,
    },
    ContentBlockDelta {
        index: u32,
        delta: Change,
    },
    ContentBlockStop {
        index: u32,
    },
    MessageDelta {
        delta: Value,
        usage: Option<Tokens>,
    },
    MessageStop {},
    Ping {},
    Error {
        error: Value,
        #[serde(rename = "request_id")]
        _request_id: Option<String>,
    },
}

#[derive(Deserialize)]
struct Header {
    role: Option<String>,
    #[serde(default)]
    content: Vec<serde::de::IgnoredAny>,
    stop_reason: Option<String>,
    usage: Option<Tokens>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Block {
    Text { text: String },
    Thinking(Thought),
    RedactedThinking { data: String },
    ToolUse(Proposal),
}

#[derive(Deserialize)]
struct Thought {
    thinking: String,
    #[serde(default)]
    signature: String,
}

#[derive(Deserialize)]
struct Proposal {
    id: String,
    name: String,
    input: Map<String, Value>,
    caller: Option<Value>,
    #[serde(skip)]
    arguments: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Change {
    TextDelta {
        text: String,
    },
    ThinkingDelta {
        thinking: String,
    },
    SignatureDelta {
        signature: String,
    },
    #[serde(rename = "input_json_delta")]
    Input {
        partial_json: String,
    },
}

impl Anthropic {
    /// Consume one SSE data value, releasing a proposal only on `message_stop`.
    ///
    /// # Errors
    /// Any malformed sequence or provider failure permanently closes the stream.
    pub(super) fn accept(&mut self, data: &str) -> Result<Option<Update>, &'static str> {
        let phase = std::mem::replace(&mut self.phase, Phase::Closed);
        let event: Event = unique_json(data)
            .and_then(serde_json::from_value)
            .map_err(|_invalid| INVALID)?;
        let mut update = None;
        self.phase = match (phase, event) {
            (Phase::Closed | Phase::CompletedCall, _) => return Err(INVALID),
            (_, Event::Error { error, .. }) => return Err(provider_error(&error)),
            (phase, Event::Ping {}) => phase,
            (Phase::Start, Event::MessageStart { message }) => {
                self.tokens = message.start()?;
                Phase::Reading(None)
            }
            (
                phase @ (Phase::Reading(None) | Phase::Deltas | Phase::AwaitStop(_)),
                Event::MessageDelta { delta, usage },
            ) => {
                self.tokens.update(usage.unwrap_or_default())?;
                self.delta(phase, &delta)?
            }
            (Phase::Reading(block), event) => self.read(block, event, &mut update)?,
            (Phase::AwaitStop(call), Event::MessageStop {}) => {
                let usage = self.tokens.total();
                if call.is_some() {
                    self.phase = Phase::CompletedCall;
                }
                return Ok(Some(Update::Done { call, usage }));
            }
            _ => return Err(INVALID),
        };
        Ok(update)
    }

    /// Take only signed or redacted thinking for a completed tool turn.
    pub(super) fn continuation(&mut self) -> Option<Value> {
        (matches!(self.phase, Phase::CompletedCall) && !self.private.is_empty())
            .then(|| Value::Array(std::mem::take(&mut self.private)))
    }

    // Usage-only deltas can come before or after the first explicit reason.
    // Repeated reasons must agree; a later refusal always vetoes a call.
    fn delta(&mut self, phase: Phase, delta: &Value) -> Result<Phase, &'static str> {
        let reason = delta.as_object().ok_or(INVALID)?.get("stop_reason");
        match (phase, reason) {
            (waiting @ Phase::AwaitStop(_), None | Some(Value::Null)) => Ok(waiting),
            (_, None | Some(Value::Null)) => Ok(Phase::Deltas),
            (phase, Some(value)) => self.finish(phase, value.as_str().ok_or(INVALID)?),
        }
    }

    fn read(
        &mut self,
        block: Option<Block>,
        event: Event,
        update: &mut Option<Update>,
    ) -> Result<Phase, &'static str> {
        match (block, event) {
            (
                None,
                Event::ContentBlockStart {
                    index,
                    mut content_block,
                },
            ) if index == self.index && self.proposal.is_none() => {
                if let Block::Text { text } = &mut content_block {
                    *update = self.text(std::mem::take(text))?;
                }
                Ok(Phase::Reading(Some(content_block)))
            }
            (Some(mut block), Event::ContentBlockDelta { index, delta }) if index == self.index => {
                *update = self.change(&mut block, delta)?;
                Ok(Phase::Reading(Some(block)))
            }
            (Some(block), Event::ContentBlockStop { index }) if index == self.index => {
                self.close(block)?;
                self.index = self.index.checked_add(1).ok_or(INVALID)?;
                Ok(Phase::Reading(None))
            }
            _ => Err(INVALID),
        }
    }

    fn text(&mut self, text: String) -> Result<Option<Update>, &'static str> {
        self.text_bytes = self.text_bytes.saturating_add(text.len());
        if self.text_bytes > MAX_FIELD {
            return Err(INVALID);
        }
        self.has_words |= !text.trim().is_empty();
        Ok((!text.is_empty()).then_some(Update::Text { text }))
    }

    fn change(&mut self, block: &mut Block, delta: Change) -> Result<Option<Update>, &'static str> {
        match (block, delta) {
            (Block::Text { .. }, Change::TextDelta { text }) => return self.text(text),
            (Block::ToolUse(tool), Change::Input { partial_json }) => {
                append(&mut tool.arguments, &partial_json)?;
            }
            (Block::Thinking(t), Change::ThinkingDelta { thinking }) if t.signature.is_empty() => {
                append(&mut t.thinking, &thinking)?;
            }
            (Block::Thinking(t), Change::SignatureDelta { signature }) => {
                append(&mut t.signature, &signature)?;
            }
            _ => return Err(INVALID),
        }
        Ok(None)
    }

    fn close(&mut self, block: Block) -> Result<(), &'static str> {
        match block {
            Block::Text { .. } => {}
            Block::ToolUse(tool) => self.proposal = Some(tool),
            Block::Thinking(t) => {
                if t.signature.trim().is_empty()
                    || t.thinking.len().saturating_add(t.signature.len()) > MAX_FIELD
                {
                    return Err(INVALID);
                }
                self.private
                    .push(json!({"type":"thinking","thinking":t.thinking,"signature":t.signature}));
            }
            Block::RedactedThinking { data } => {
                if data.trim().is_empty() || data.len() > MAX_FIELD {
                    return Err(INVALID);
                }
                self.private
                    .push(json!({"type":"redacted_thinking","data":data}));
            }
        }
        Ok(())
    }

    fn finish(&mut self, phase: Phase, reason: &str) -> Result<Phase, &'static str> {
        match (phase, reason) {
            (_, "refusal") => Err("refused"),
            (_, "max_tokens" | "model_context_window_exceeded") => Err("usage_limit"),
            (waiting @ Phase::AwaitStop(Some(_)), "tool_use")
            | (waiting @ Phase::AwaitStop(None), "end_turn") => Ok(waiting),
            (Phase::AwaitStop(_), _) => Err(INVALID),
            (_, "end_turn") if self.has_words && self.proposal.is_none() => {
                Ok(Phase::AwaitStop(None))
            }
            (_, "tool_use") => Ok(Phase::AwaitStop(Some(
                self.proposal.take().ok_or(INVALID)?.complete()?,
            ))),
            _ => Err(INVALID),
        }
    }
}

fn append(target: &mut String, fragment: &str) -> Result<(), &'static str> {
    if target.len().saturating_add(fragment.len()) > MAX_FIELD {
        return Err(INVALID);
    }
    target.push_str(fragment);
    Ok(())
}

impl Header {
    fn start(self) -> Result<Tokens, &'static str> {
        if self.role.is_some_and(|role| role != "assistant")
            || !self.content.is_empty()
            || self.stop_reason.is_some()
        {
            return Err(INVALID);
        }
        // The header's output count is provisional. Report output only
        // when a cumulative message delta actually supplied it.
        let mut tokens = self.usage.unwrap_or_default();
        tokens.output_tokens = None;
        Ok(tokens)
    }
}

impl Proposal {
    fn complete(self) -> Result<Call, &'static str> {
        // The start contains an empty placeholder, never part of the JSON stream.
        if !self.input.is_empty() || self.caller.is_some_and(|caller| caller["type"] != "direct") {
            return Err(INVALID);
        }
        if self.arguments.is_empty() {
            // A no-argument tool can have no input deltas at all.
            let proposal = call(self.id, self.name, "{}")?;
            return (proposal.name == Tool::View)
                .then_some(proposal)
                .ok_or(INVALID);
        }
        call(self.id, self.name, &self.arguments)
    }
}

fn provider_error(error: &Value) -> &'static str {
    match error.get("code").unwrap_or(&error["type"]).as_str() {
        Some("authentication_error" | "permission_error") => "key_refused",
        Some("rate_limit_error" | "billing_error" | "usage_limit") => "usage_limit",
        Some("refusal" | "content_filter") => "refused",
        Some("unsupported_images") => "unsupported_images",
        Some("unsupported_streaming") => "unsupported_streaming",
        Some("unsupported_tools") => "unsupported_tools",
        _ => "provider_error",
    }
}

#[cfg(test)]
mod tests;
