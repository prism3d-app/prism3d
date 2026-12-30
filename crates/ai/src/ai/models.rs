//! The models a provider offers, read from its own list, which is also how a provider is checked
//! before it is saved: a list answered means the address, and any key, work.

use reqwest::StatusCode;
use reqwest::header::HeaderMap;
use reqwest::header::HeaderName;
use reqwest::header::HeaderValue;
use serde::Serialize;
use serde_json::Value;

use super::provider::Kind;
use super::reach::Answer;
use super::reach::Destination;
use super::reach::Endpoints;
use super::reach::Failure;
use super::reach::Network;
use super::reach::Reach;
use super::reach::Sending;
use super::reach::answered;

/// The Anthropic API version every request names.
const ANTHROPIC_VERSION: &str = "2026-10-21";

/// The most models kept from one list.
const MOST_MODELS: usize = 2000;

/// A model as the provider lists it. The invoice picker keeps the original
/// order and does not filter on the CAD agent's requirements (ADR 0027).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub capabilities: Capabilities,
}

/// A provider can omit any of these. Unknown is neither a refusal nor a
/// promise that a request will work.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct Capabilities {
    pub images: Option<bool>,
    pub tools: Option<bool>,
    pub streaming: Option<bool>,
}

/// Only a well-formed list can tell us that a feature is missing.
fn includes(list: Option<&Value>, feature: &str) -> Option<bool> {
    let items = list?.as_array()?;
    let mut found = false;
    for item in items {
        let name = item.as_str()?.trim();
        if name.is_empty() {
            return None;
        }
        found |= name == feature;
    }
    Some(found)
}

/// Where a list is asked for: a native provider, or an OpenAI-compatible address.
pub struct Asking<'a> {
    pub kind: Kind,
    /// The OpenAI-compatible address, and whether the person confirmed it on their network.
    pub address: Option<(&'a str, bool)>,
    pub key: Option<&'a str>,
}

/// The provider's models, in its own order.
pub async fn list(reach: &Reach, asking: &Asking<'_>) -> Result<Vec<Model>, Failure> {
    let (url, allow_private) = list_url(reach, asking)?;
    let headers = headers(asking.kind, asking.key)?;
    let to = Destination {
        url: &url,
        network: Network::provider(allow_private, asking.key),
    };
    let answer = reach.ask(&to, headers, Sending::Get).await?;
    refused(asking.kind, &answer)?;
    let models = match asking.kind {
        Kind::Anthropic => anthropic(&answer.body),
        Kind::Gemini => gemini(&answer.body),
        Kind::Chatgpt => chatgpt(&answer.body),
        Kind::Openai | Kind::Xai | Kind::OpenaiCompatible => openai(&answer.body),
    };
    models.ok_or(Failure::Answer)
}

/// A failed answer: for ChatGPT, what its plan allows, else a refused key or another failure.
fn refused(kind: Kind, answer: &Answer) -> Result<(), Failure> {
    match plan_refusal(answer).filter(|_| kind.signs_in()) {
        Some(failure) => Err(failure),
        None => answered(answer.status),
    }
}

/// Why OpenAI refused a request made with a ChatGPT plan, if it says why.
pub fn plan_refusal(answer: &Answer) -> Option<Failure> {
    let body = &answer.body;
    let code = ["/error/code", "/code", "/error"]
        .iter()
        .find_map(|at| body.pointer(at).and_then(Value::as_str));
    match code {
        Some("subscription_sharing_usage_limit_exceeded") => Some(Failure::UsageLimit),
        Some("subscription_sharing_user_not_eligible") => Some(Failure::PlanNotShared),
        _ => (answer.status == StatusCode::UNAUTHORIZED).then_some(Failure::SignInAgain),
    }
}

fn list_url(reach: &Reach, asking: &Asking<'_>) -> Result<(String, bool), Failure> {
    if asking.kind.native() {
        return Ok((native_list(&reach.endpoints, asking.kind), true));
    }
    let (address, confirmed) = asking.address.ok_or(Failure::Unreachable)?;
    Ok((format!("{address}/models"), confirmed))
}

fn native_list(endpoints: &Endpoints, kind: Kind) -> String {
    match kind {
        Kind::Anthropic => format!("{}/models?limit=1000", endpoints.anthropic),
        Kind::Gemini => format!("{}/models?pageSize=1000", endpoints.gemini),
        Kind::Xai => format!("{}/models", endpoints.xai),
        Kind::Openai | Kind::Chatgpt | Kind::OpenaiCompatible => {
            format!("{}/models", endpoints.openai)
        }
    }
}

/// Both CAD and invoice reading use the same providers. Only Gemini
/// selects a different URL for streaming; all other APIs use the body.
pub(super) fn inference_url(
    endpoints: &Endpoints,
    kind: Kind,
    address: Option<(&str, bool)>,
    model: &str,
    stream_gemini: bool,
) -> Result<(String, bool), Failure> {
    match kind {
        Kind::Anthropic => Ok((format!("{}/messages", endpoints.anthropic), true)),
        Kind::Openai | Kind::Chatgpt => Ok((format!("{}/responses", endpoints.openai), true)),
        Kind::Gemini => Ok((gemini_url(&endpoints.gemini, model, stream_gemini)?, true)),
        Kind::Xai => Ok((format!("{}/chat/completions", endpoints.xai), true)),
        Kind::OpenaiCompatible => {
            let (address, confirmed) = address.ok_or(Failure::Unreachable)?;
            Ok((format!("{address}/chat/completions"), confirmed))
        }
    }
}

/// A provider-supplied model ID must remain one path segment.
fn gemini_url(base: &str, model: &str, streaming: bool) -> Result<String, Failure> {
    let mut url = url::Url::parse(base).map_err(|_not_an_address| Failure::Unreachable)?;
    let method = if streaming {
        "streamGenerateContent"
    } else {
        "generateContent"
    };
    url.path_segments_mut()
        .map_err(|()| Failure::Unreachable)?
        .push("models")
        .push(&format!("{model}:{method}"));
    if streaming {
        url.query_pairs_mut().append_pair("alt", "sse");
    }
    Ok(url.into())
}

/// Each provider's way of sending a key, each marked sensitive so it is never logged.
pub(super) fn headers(kind: Kind, key: Option<&str>) -> Result<HeaderMap, Failure> {
    let mut headers = HeaderMap::new();
    for (name, value) in key.map(|key| key_headers(kind, key)).unwrap_or_default() {
        let mut value =
            HeaderValue::from_str(&value).map_err(|_invalid_header_value| Failure::Key)?;
        value.set_sensitive(name != "anthropic-version");
        headers.insert(HeaderName::from_static(name), value);
    }
    Ok(headers)
}

fn key_headers(kind: Kind, key: &str) -> Vec<(&'static str, String)> {
    match kind {
        Kind::Anthropic => vec![
            ("x-api-key", key.to_string()),
            ("anthropic-version", ANTHROPIC_VERSION.to_string()),
        ],
        Kind::Gemini => vec![("x-goog-api-key", key.to_string())],
        Kind::Openai | Kind::Xai | Kind::Chatgpt | Kind::OpenaiCompatible => {
            vec![("authorization", format!("Bearer {key}"))]
        }
    }
}

/// Server tools and asynchronous tools are not evidence for client-side calls.
fn anthropic(answer: &Value) -> Option<Vec<Model>> {
    entries(answer, "data", |entry| {
        let id = entry.get("id")?.as_str()?;
        let capabilities = Capabilities {
            images: entry
                .pointer("/capabilities/image_input/supported")
                .and_then(Value::as_bool),
            ..Capabilities::default()
        };
        Some(model(id, entry.get("display_name"), capabilities))
    })
}

/// A plain OpenAI model list supplies no capability evidence. Some compatible
/// servers include flags or OpenRouter's modalities and supported parameters.
fn openai(answer: &Value) -> Option<Vec<Model>> {
    entries(answer, "data", |entry| {
        let id = entry.get("id")?.as_str()?;
        let flag = |key: &str| entry.get("capabilities")?.get(key)?.as_bool();
        let capabilities = Capabilities {
            images: includes(entry.pointer("/architecture/input_modalities"), "image")
                .or_else(|| flag("vision")),
            tools: includes(entry.get("supported_parameters"), "tools").or_else(|| flag("tools")),
            streaming: flag("streaming"),
        };
        Some(model(id, entry.get("name"), capabilities))
    })
}

/// `{"models": [{"slug", "display_name", "visibility"}]}`, as a ChatGPT plan lists them; only the
/// models ChatGPT lists, not those it keeps hidden.
fn chatgpt(answer: &Value) -> Option<Vec<Model>> {
    entries(answer, "models", |entry| {
        (entry.get("visibility")? == "list").then_some(())?;
        let id = entry.get("slug")?.as_str()?;
        let capabilities = Capabilities {
            images: includes(entry.get("input_modalities"), "image"),
            ..Capabilities::default()
        };
        Some(model(id, entry.get("display_name"), capabilities))
    })
}

/// `{"models": [{"name": "models/…", "displayName", "supportedGenerationMethods"}]}`; only models
/// that generate content, not embedding models.
fn gemini(answer: &Value) -> Option<Vec<Model>> {
    entries(answer, "models", |entry| {
        let methods = entry.get("supportedGenerationMethods")?.as_array()?;
        methods
            .iter()
            .any(|method| method == "generateContent")
            .then_some(())?;
        let id = entry.get("name")?.as_str()?;
        Some(model(
            id.strip_prefix("models/").unwrap_or(id),
            entry.get("displayName"),
            Capabilities::default(),
        ))
    })
}

/// The list under `field`, each entry read by `read`; an entry it cannot read is left out.
fn entries(
    answer: &Value,
    field: &str,
    read: impl Fn(&Value) -> Option<Model>,
) -> Option<Vec<Model>> {
    let list = answer.get(field)?.as_array()?;
    Some(list.iter().filter_map(read).take(MOST_MODELS).collect())
}

fn model(id: &str, name: Option<&Value>, capabilities: Capabilities) -> Model {
    let name = name
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(id);
    Model {
        id: id.to_string(),
        name: name.to_string(),
        capabilities,
    }
}

#[cfg(test)]
mod tests;
