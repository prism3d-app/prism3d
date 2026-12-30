//! Resolve only the stored connection. The browser cannot select a network
//! address, authorize a redirect, or pass its own provider headers.

use reqwest::StatusCode;
use reqwest::header::HeaderMap;
use serde_json::Value;

use super::{Access, Turn};
use crate::ai::check::{Target, saved_key};
use crate::ai::models::{completions_url, headers};
use crate::ai::provider::Kind;
use crate::ai::reach::{self, Destination, Failure, Network, events, events::Events};
use crate::ai::store::Saved;
use crate::app::AppState;
use crate::error::{ApiError, ApiResult};

pub(super) struct Request {
    url: String,
    network: Network,
    headers: HeaderMap,
    body: Value,
}

pub(super) fn prepare(state: &AppState, saved: &Saved, turn: &Turn) -> ApiResult<Request> {
    if !matches!(saved.kind, Kind::Xai | Kind::OpenaiCompatible) {
        return Err(ApiError::CodedRefusal {
            code: "unsupported_provider",
            reason: "This provider does not yet support CAD turns.",
        });
    }
    let key = saved_key(state, saved)?;
    let key = key.as_deref();
    if saved.kind.native() && key.is_none() {
        return Err(upstream(Failure::Key));
    }
    // A malformed shared row must not widen the network grant or spend a key.
    if saved.owner.is_none()
        && !crate::ai::store::for_workshop(
            saved.kind,
            saved.confirmed_host.as_deref(),
            key.is_some(),
        )
    {
        return Err(upstream(Failure::NotLocal));
    }
    let (url, private) = completions_url(
        &state.ai_reach.endpoints,
        saved.kind,
        Target::of(saved).address,
    )
    .map_err(upstream)?;
    Ok(Request {
        url,
        network: Network::provider(private, key),
        headers: headers(saved.kind, key).map_err(upstream)?,
        body: turn.body(),
    })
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
            return Err(refusal(answer.status, &answer.body));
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
    use prism3d_host_db::Pool;
    use serde_json::json;
    use uuid::Uuid;

    use super::*;
    use crate::Reach;
    use crate::app::Identity;

    #[tokio::test]
    async fn an_inconsistent_stored_connection_never_supplies_a_destination() {
        let state = AppState {
            pool: Pool::Sqlite(sqlx::SqlitePool::connect_lazy("sqlite::memory:").unwrap()),
            settings_key: None,
            identity: Identity::Ingress,
            ai_reach: Reach::default(),
        };
        let mut saved = Saved {
            id: Uuid::new_v4(),
            owner: None,
            kind: Kind::OpenaiCompatible,
            address: Some("https://example.invalid".into()),
            confirmed_host: None,
            sealed_key: None,
            updated_at: Utc::now(),
        };
        let turn = serde_json::from_value(json!({
            "provider":saved.id, "revision":saved.updated_at, "model":"fixture",
            "messages":[{"role":"user","text":"Draw a circle.","images":[]}]
        }))
        .expect("valid turn");
        assert!(matches!(
            prepare(&state, &saved, &turn),
            Err(ApiError::Upstream {
                code: "not_local",
                ..
            })
        ));
        saved.kind = Kind::Xai;
        saved.owner = Some(Uuid::new_v4());
        assert!(matches!(
            prepare(&state, &saved, &turn),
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
