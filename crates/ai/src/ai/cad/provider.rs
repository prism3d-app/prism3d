//! Resolve only the stored connection. The browser cannot select a network
//! address, authorize a redirect, or pass its own provider headers.

use reqwest::StatusCode;
use reqwest::header::HeaderMap;
use serde_json::Value;

use super::{Access, Turn, anthropic, gemini, responses};
use crate::ai::chatgpt;
use crate::ai::check::{Target, saved_key};
use crate::ai::models::{headers, inference_url, plan_refusal};
use crate::ai::provider::Kind;
use crate::ai::reach::{self, Destination, Failure, Network, events, events::Events};
use crate::ai::store::Saved;
use crate::error::{ApiError, ApiResult};

pub(super) struct Request {
    pub(super) kind: Kind,
    url: String,
    network: Network,
    headers: HeaderMap,
    body: Value,
}

pub(super) async fn prepare(access: &Access, saved: &Saved, turn: &Turn) -> ApiResult<Request> {
    let state = &access.state;
    let opened = access.opened(turn)?;
    let key = if saved.kind.signs_in() {
        let token = chatgpt::access_token(state, &access.caller, saved).await?;
        // Refresh may have waited on the issuer or another request.
        access.selected().await?;
        Some(token)
    } else {
        saved_key(state, saved)?
    };
    validate_connection(saved, key.is_some())?;
    let body = match saved.kind {
        Kind::Xai | Kind::OpenaiCompatible => turn.body(),
        Kind::Chatgpt | Kind::Openai => responses::body(turn, &opened),
        Kind::Anthropic => anthropic::body(turn, &opened),
        Kind::Gemini => gemini::body(turn, &opened),
    };
    let (url, private) = inference_url(
        &state.ai_reach.endpoints,
        saved.kind,
        Target::of(saved).address,
        &turn.model,
        true,
    )
    .map_err(upstream)?;
    Ok(Request {
        kind: saved.kind,
        url,
        network: Network::provider(private, key.as_deref()),
        headers: headers(saved.kind, key.as_deref()).map_err(upstream)?,
        body,
    })
}

fn validate_connection(saved: &Saved, keyed: bool) -> ApiResult<()> {
    if saved.kind.native() && !keyed {
        return Err(upstream(Failure::Key));
    }
    // A malformed shared row must not widen the network grant or spend a key.
    if saved.owner.is_none()
        && !crate::ai::store::for_workshop(saved.kind, saved.confirmed_host.as_deref(), keyed)
    {
        return Err(upstream(Failure::NotLocal));
    }
    Ok(())
}

pub(super) fn plan_code(kind: Kind, code: &'static str) -> &'static str {
    if kind.signs_in() && code == "key_refused" {
        "sign_in_again"
    } else {
        code
    }
}

fn upstream(failure: Failure) -> ApiError {
    ApiError::Upstream {
        code: failure.code(),
        reason: failure.message(),
    }
}

impl Request {
    pub(super) async fn open(&self, access: &Access) -> Result<Events, &'static str> {
        let to = Destination {
            url: &self.url,
            network: self.network,
        };
        let request = events::prepare(to, self.headers.clone(), &self.body)
            .await
            .map_err(Failure::code)?;
        // Resolution can wait. Check the exact session and provider again
        // after DNS, immediately before handing the body to the HTTP client.
        access.check().await?;
        let response = request.send().await.map_err(|_transport| "unreachable")?;
        let limit = access.state.ai_reach.most_bytes;
        if !response.status().is_success() {
            let answer = reach::read(response, limit).await.map_err(Failure::code)?;
            if self.kind == Kind::Gemini && gemini::invalid_key(&answer.body["error"]) {
                return Err("key_refused");
            }
            if self.kind.signs_in()
                && let Some(failure) = plan_refusal(&answer)
            {
                return Err(failure.code());
            }
            return Err(plan_code(self.kind, refusal(answer.status, &answer.body)));
        }
        if !events::streamed(response.headers()) {
            return Err("unsupported_streaming");
        }
        Ok(Events::new(response, limit))
    }
}

fn refusal(status: StatusCode, body: &Value) -> &'static str {
    match status {
        StatusCode::TOO_MANY_REQUESTS => "usage_limit",
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "key_refused",
        status if status.is_redirection() => "redirect",
        status if status.is_client_error() => {
            match body.pointer("/error/param").and_then(Value::as_str) {
                Some("tools" | "tool_choice") => "unsupported_tools",
                Some("image" | "image_url") => "unsupported_images",
                Some("stream") => "unsupported_streaming",
                _ => "refused",
            }
        }
        _ => "provider_error",
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn an_inconsistent_stored_connection_never_supplies_a_destination() {
        let mut saved = Saved {
            id: Uuid::new_v4(),
            owner: None,
            kind: Kind::OpenaiCompatible,
            address: Some("https://example.invalid".into()),
            confirmed_host: None,
            sealed_key: None,
            updated_at: Utc::now(),
        };
        assert!(matches!(
            validate_connection(&saved, false),
            Err(ApiError::Upstream {
                code: "not_local",
                ..
            })
        ));
        saved.kind = Kind::Xai;
        saved.owner = Some(Uuid::new_v4());
        assert!(matches!(
            validate_connection(&saved, false),
            Err(ApiError::Upstream {
                code: "key_refused",
                ..
            })
        ));
    }

    #[test]
    fn provider_errors_never_forward_the_body_or_the_parameter() {
        for (param, expected) in [
            ("tools", "unsupported_tools"),
            ("tool_choice", "unsupported_tools"),
            ("image_url", "unsupported_images"),
            ("stream", "unsupported_streaming"),
            ("private", "refused"),
        ] {
            let body = json!({"error":{"param":param, "message":"private"}});
            assert_eq!(refusal(StatusCode::BAD_REQUEST, &body), expected);
        }
        assert_eq!(refusal(StatusCode::FOUND, &Value::Null), "redirect");
        assert_eq!(refusal(StatusCode::FORBIDDEN, &Value::Null), "key_refused");
    }
}
