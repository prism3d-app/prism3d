//! Anthropic Messages. A stopped content block is not a completed message.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::input::{Image, Message, Turn, instructions, tools};
use super::{Call, INVALID, MAX_FIELD, Tool, Update, Usage, call, unique_json};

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
    initial: Tokens,
}

#[derive(Default)]
enum Phase {
    #[default]
    Start,
    Reading(Option<Block>),
    AwaitStop(Option<Call>, Option<Usage>),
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
        let event: Event =
            serde_json::from_value(unique_json(data)?).map_err(|_invalid| INVALID)?;
        let mut update = None;
        self.phase = match (phase, event) {
            (Phase::Closed | Phase::CompletedCall, _) => return Err(INVALID),
            (_, Event::Error { error, .. }) => return Err(provider_error(&error)),
            (phase, Event::Ping {}) => phase,
            (Phase::Start, Event::MessageStart { message }) => {
                self.initial = message.start()?;
                Phase::Reading(None)
            }
            (Phase::Reading(None), Event::MessageDelta { delta, usage }) => {
                let call = self.finish(delta["stop_reason"].as_str().ok_or(INVALID)?)?;
                let usage = self.initial.total(usage.unwrap_or_default())?;
                Phase::AwaitStop(call, usage)
            }
            (Phase::Reading(block), event) => self.read(block, event, &mut update)?,
            (Phase::AwaitStop(call, usage), Event::MessageStop {}) => {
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

    fn finish(&mut self, reason: &str) -> Result<Option<Call>, &'static str> {
        match reason {
            "refusal" => Err("refused"),
            "max_tokens" | "model_context_window_exceeded" => Err("usage_limit"),
            "end_turn" if self.has_words && self.proposal.is_none() => Ok(None),
            "tool_use" => self.proposal.take().ok_or(INVALID)?.complete().map(Some),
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
        Ok(self.usage.unwrap_or_default())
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

#[derive(Default, Deserialize)]
struct Tokens {
    input_tokens: Option<u64>,
    #[serde(rename = "cache_read_input_tokens")]
    read: Option<u64>,
    #[serde(rename = "cache_creation_input_tokens")]
    created: Option<u64>,
    output_tokens: Option<u64>,
}

impl Tokens {
    fn total(&self, last: Self) -> Result<Option<Usage>, &'static str> {
        // The final output count is cumulative; cached input is reported separately.
        let (Some(input), Some(output_tokens)) =
            (last.input_tokens.or(self.input_tokens), last.output_tokens)
        else {
            return Ok(None);
        };
        let read = last.read.or(self.read).unwrap_or_default();
        let created = last.created.or(self.created).unwrap_or_default();
        let input_tokens = input
            .checked_add(read)
            .and_then(|n| n.checked_add(created))
            .ok_or(INVALID)?;
        Ok(Some(Usage {
            input_tokens,
            output_tokens,
        }))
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
