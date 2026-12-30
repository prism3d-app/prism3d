//! Chat Completions separates the last choice from the end of the stream.
//! Even a complete proposal can still be followed by an upstream error.

use serde::Deserialize;
use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

use super::{Call, MAX_FIELD, Tool, Update, Usage, valid_id};

const INVALID: &str = "unreadable_answer";

/// One xAI or OpenAI-compatible stream, without a copy of delivered text.
#[derive(Default)]
pub(super) struct Completions {
    phase: Phase,
    usage: Option<Usage>,
}

enum Phase {
    Reading(Answer),
    Finished(Option<Call>),
    Closed,
}

impl Default for Phase {
    fn default() -> Self {
        Self::Reading(Answer::default())
    }
}

#[derive(Default)]
struct Answer {
    text_bytes: usize,
    has_words: bool,
    call: Option<Proposal>,
}

#[derive(Default)]
struct Proposal {
    id: Option<String>,
    name: String,
    arguments: String,
}

impl Completions {
    /// Consume one framed SSE data value. Only `[DONE]` can release a call.
    ///
    /// # Errors
    /// A provider failure or invalid stream ends the turn with a public code.
    pub(super) fn accept(&mut self, data: &str) -> Result<Option<Update>, &'static str> {
        // Leave the stream closed on every error, including after a valid finish.
        let phase = std::mem::replace(&mut self.phase, Phase::Closed);
        if data == "[DONE]" {
            let Phase::Finished(call) = phase else {
                return Err(INVALID);
            };
            return Ok(Some(Update::Done {
                call,
                usage: self.usage.take(),
            }));
        }

        let chunk: Chunk = serde_json::from_str(data).map_err(|_invalid_chunk| INVALID)?;
        if let Some(error) = chunk.error {
            return Err(provider_error(&error));
        }
        if let Some(tokens) = chunk.usage {
            if self.usage.is_some() {
                return Err(INVALID);
            }
            self.usage = Some(Usage {
                input_tokens: tokens.prompt_tokens,
                output_tokens: tokens.completion_tokens,
            });
            if let Phase::Finished(call) = &phase {
                // OpenRouter can repeat the finish in its usage trailer.
                // No trailer may add content or change the outcome.
                chunk
                    .choice
                    .map(|choice| choice.check_trailer(call.is_some()))
                    .transpose()?;
                self.phase = phase;
                return Ok(None);
            }
        }
        let Phase::Reading(answer) = phase else {
            return Err(INVALID);
        };
        let (next, update) = answer.append(chunk.choice.ok_or(INVALID)?)?;
        self.phase = next;
        Ok(update)
    }
}

impl Answer {
    fn append(mut self, choice: Choice) -> Result<(Phase, Option<Update>), &'static str> {
        let (delta, finish) = choice.into_delta()?;
        if let Some(part) = delta.tool_call {
            self.call.get_or_insert_default().append(part)?;
        }
        let text = delta.content.filter(|text| !text.is_empty());
        if let Some(text) = &text {
            self.text_bytes = self.text_bytes.saturating_add(text.len());
            if self.text_bytes > MAX_FIELD {
                return Err(INVALID);
            }
            self.has_words |= !text.trim().is_empty();
        }
        let phase = match finish.as_deref() {
            None => Phase::Reading(self),
            Some("stop") if self.has_words && self.call.is_none() => Phase::Finished(None),
            Some("tool_calls") => Phase::Finished(Some(self.call.ok_or(INVALID)?.complete()?)),
            Some("content_filter" | "refusal") => return Err("refused"),
            Some("length") => return Err("usage_limit"),
            Some("error") => return Err("provider_error"),
            Some(_) => return Err(INVALID),
        };
        Ok((phase, text.map(|text| Update::Text { text })))
    }
}

impl Proposal {
    fn append(&mut self, part: ToolDelta) -> Result<(), &'static str> {
        if part.index != 0 || part.kind.as_deref().is_some_and(|kind| kind != "function") {
            return Err(INVALID);
        }
        // The id identifies the start of a call. A second header at the
        // same index is not a continuation, even if it repeats the id.
        if let Some(id) = part.id {
            if self.id.is_some() || !valid_id(&id) {
                return Err(INVALID);
            }
            self.id = Some(id);
        } else if part.function.is_none() {
            return Err(INVALID);
        }
        if let Some(function) = part.function {
            append(&mut self.name, function.name.as_deref().unwrap_or_default())?;
            append(
                &mut self.arguments,
                function.arguments.as_deref().unwrap_or_default(),
            )?;
        }
        Ok(())
    }

    fn complete(self) -> Result<Call, &'static str> {
        let name = Tool::deserialize(Value::String(self.name)).map_err(|_unknown_tool| INVALID)?;
        let mut json = serde_json::Deserializer::from_str(&self.arguments);
        let Value::Object(arguments) = Argument
            .deserialize(&mut json)
            .map_err(|_bad_json| INVALID)?
        else {
            return Err(INVALID);
        };
        json.end().map_err(|_extra_data| INVALID)?;
        Ok(Call {
            id: self.id.ok_or(INVALID)?,
            name,
            arguments,
        })
    }
}

fn append(field: &mut String, fragment: &str) -> Result<(), &'static str> {
    if field.len().saturating_add(fragment.len()) > MAX_FIELD {
        return Err(INVALID);
    }
    field.push_str(fragment);
    Ok(())
}

fn provider_error(error: &Value) -> &'static str {
    let code = error.get("code").unwrap_or(&error["type"]);
    match code.as_str() {
        Some("invalid_api_key" | "authentication_error") => "key_refused",
        Some("insufficient_quota" | "rate_limit_exceeded" | "usage_limit") => "usage_limit",
        Some("content_filter" | "content_policy_violation") => "refused",
        Some("unsupported_tools") => "unsupported_tools",
        Some("unsupported_images") => "unsupported_images",
        Some("unsupported_streaming") => "unsupported_streaming",
        _ => "provider_error",
    }
}

// Deserialize only the public payload and completion signals. In particular,
// reasoning, fingerprints, log probabilities and error messages are not text.
#[derive(Deserialize)]
struct Chunk {
    #[serde(default, rename = "choices", deserialize_with = "at_most_one")]
    choice: Option<Choice>,
    usage: Option<Tokens>,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct Tokens {
    prompt_tokens: u64,
    completion_tokens: u64,
}

#[derive(Deserialize)]
struct Choice {
    #[serde(default)]
    index: u32,
    delta: Option<Delta>,
    finish_reason: Option<String>,
    error: Option<Value>,
}

impl Choice {
    fn check_trailer(self, with_call: bool) -> Result<(), &'static str> {
        let (delta, reason) = self.into_delta()?;
        let expected = if with_call { "tool_calls" } else { "stop" };
        if reason.as_deref() != Some(expected)
            || delta.content.is_some_and(|text| !text.is_empty())
            || delta.tool_call.is_some()
        {
            return Err(INVALID);
        }
        Ok(())
    }

    fn into_delta(self) -> Result<(Delta, Option<String>), &'static str> {
        let delta = match self.delta {
            Some(delta) => delta,
            None if self.finish_reason.is_some() || self.error.is_some() => Delta::default(),
            None => return Err(INVALID),
        };
        if let Some(error) = self.error.as_ref().or(delta.error.as_ref()) {
            return Err(provider_error(error));
        }
        if self.index != 0
            || delta.function_call.is_some()
            || delta
                .role
                .as_deref()
                .is_some_and(|role| role != "assistant")
        {
            return Err(INVALID);
        }
        if delta.refusal.is_some() {
            return Err("refused");
        }
        Ok((delta, self.finish_reason))
    }
}

#[derive(Default, Deserialize)]
struct Delta {
    role: Option<String>,
    content: Option<String>,
    #[serde(default, rename = "tool_calls", deserialize_with = "at_most_one")]
    tool_call: Option<ToolDelta>,
    function_call: Option<serde::de::IgnoredAny>,
    refusal: Option<serde::de::IgnoredAny>,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct ToolDelta {
    index: u32,
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
    function: Option<Function>,
}

#[derive(Deserialize)]
struct Function {
    name: Option<String>,
    arguments: Option<String>,
}

// Stop at a second entry instead of allocating a provider-sized list of
// choices or calls. Null and an empty array both mean there is no delta.
fn at_most_one<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    struct Single<T>(std::marker::PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for Single<T> {
        type Value = Option<T>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("at most one item")
        }

        fn visit_unit<E>(self) -> Result<Option<T>, E> {
            Ok(None)
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Option<T>, A::Error> {
            let first = items.next_element()?;
            if items.next_element::<serde::de::IgnoredAny>()?.is_some() {
                return Err(serde::de::Error::custom("multiple items"));
            }
            Ok(first)
        }
    }

    input.deserialize_any(Single(std::marker::PhantomData))
}

// Value's normal map decoder silently overwrites duplicate properties.
// Reject ambiguity at every level of a proposed command, including arrays.
struct Argument;

impl<'de> DeserializeSeed<'de> for Argument {
    type Value = Value;

    fn deserialize<D: serde::Deserializer<'de>>(self, input: D) -> Result<Value, D::Error> {
        input.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Argument {
    type Value = Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON value without duplicate keys")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = input.next_key::<String>()? {
            if object
                .insert(key, input.next_value_seed(Argument)?)
                .is_some()
            {
                return Err(serde::de::Error::custom("duplicate argument key"));
            }
        }
        Ok(Value::Object(object))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
        let mut array = Vec::new();
        while let Some(value) = input.next_element_seed(Argument)? {
            array.push(value);
        }
        Ok(Value::Array(array))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests;
