//! A single, stateless model turn. Only the browser can apply a proposal
//! to its current CAD session (ADR 0033).

mod completions;
mod input;
mod provider;

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Sse, sse::Event};
use axum::routing::post;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::time::{Instant, timeout_at};
use uuid::Uuid;

use super::http::no_store;
use super::reach::{Failure, READING_TIMES, events::Events};
use super::store::{self, Saved};
use crate::app::{AppState, Identity, SignedIn};
use crate::error::{ApiError, ApiResult, internal};
use crate::{Host, Reach, SettingsKey};
use completions::Completions;
use input::Turn;

// Bound the whole exchange, including base64 pictures, separately from
// individual text, argument and tool result fields.
const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_FIELD: usize = 256 * 1024;
// Do not let a silent provider hold a revoked session until the turn timeout.
const ACCESS_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
enum Tool {
    #[serde(rename = "cad_command")]
    Command,
    #[serde(rename = "cad_measure")]
    Measure,
    #[serde(rename = "cad_view")]
    View,
}

#[derive(Debug, PartialEq, Serialize)]
struct Call {
    id: String,
    name: Tool,
    arguments: Map<String, Value>,
}

#[derive(Debug, PartialEq, Serialize)]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Update {
    Text {
        text: String,
    },
    Done {
        call: Option<Call>,
        usage: Option<Usage>,
    },
    Error {
        code: &'static str,
    },
}

// A short opaque call identifier, echoed to correlate one result.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id.bytes().all(|byte| byte.is_ascii_graphic())
}

/// Mount beside provider settings only in a release with the CAD editor.
pub fn cad_routes(host: Host, settings_key: Option<Arc<SettingsKey>>, ai_reach: Reach) -> Router {
    Router::new()
        .route("/api/ai/cad/turn", post(turn))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(axum::middleware::map_response(no_store))
        .with_state(AppState {
            pool: host.pool.clone(),
            identity: Identity::Local(Arc::new(host)),
            settings_key,
            ai_reach,
        })
}

const INVALID: ApiError = ApiError::CodedRefusal {
    code: "invalid_turn",
    reason: "Check the model, conversation and pictures before asking again.",
};

async fn turn(
    State(state): State<AppState>,
    caller: SignedIn,
    sent: Result<Json<Turn>, JsonRejection>,
) -> ApiResult {
    let Json(turn) = sent.map_err(|rejection| match rejection.status() {
        status @ (StatusCode::PAYLOAD_TOO_LARGE | StatusCode::UNSUPPORTED_MEDIA_TYPE) => {
            ApiError::Status(status)
        }
        _ => INVALID,
    })?;
    if !turn.valid() {
        return Err(INVALID);
    }
    let access = Access {
        caller,
        state,
        provider: turn.provider,
        revision: turn.revision,
    };
    let selected = access.selected().await?;
    let request = provider::prepare(&access.state, &selected, &turn)?;
    let deadline = Instant::now() + access.state.ai_reach.timeout * READING_TIMES;
    let reply = Reply {
        access,
        deadline,
        source: Source::Start(request),
        parser: Completions::default(),
    };
    Ok(Sse::new(stream::unfold(Some(reply), send)).into_response())
}

struct Access {
    state: AppState,
    caller: SignedIn,
    provider: Uuid,
    revision: DateTime<Utc>,
}

impl Access {
    async fn selected(&self) -> ApiResult<Saved> {
        let saved = store::one(&self.state.pool, self.caller.profile(), self.provider)
            .await
            .map_err(internal("read CAD provider"))?
            .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
        self.caller.recheck().await?;
        if saved.updated_at != self.revision {
            return Err(ApiError::CodedConflict {
                code: "provider_changed",
                reason: "This connection changed. Choose the model again.",
            });
        }
        Ok(saved)
    }

    async fn check(&self) -> Result<(), &'static str> {
        self.selected()
            .await
            .map(|_| ())
            .map_err(|_revoked| "access_lost")
    }
}

enum Source {
    Start(provider::Request),
    Reading(Events),
}

struct Reply {
    access: Access,
    deadline: Instant,
    source: Source,
    parser: Completions,
}

impl Reply {
    async fn next(&mut self) -> Result<Update, &'static str> {
        let read = self.source.receive(&mut self.parser, &self.access);
        tokio::pin!(read);
        loop {
            tokio::select! {
                result = &mut read => {
                    self.access.check().await?;
                    return result;
                }
                () = tokio::time::sleep(ACCESS_INTERVAL) => self.access.check().await?,
            }
        }
    }
}

impl Source {
    async fn receive(
        &mut self,
        parser: &mut Completions,
        access: &Access,
    ) -> Result<Update, &'static str> {
        loop {
            let events = match self {
                Self::Start(request) => {
                    *self = Self::Reading(request.open(access).await?);
                    continue;
                }
                Self::Reading(events) => events,
            };
            let data = events.next().await.map_err(Failure::code)?;
            if let Some(update) = parser.accept(&data)? {
                return Ok(update);
            }
        }
    }
}

// The downstream response owns the provider stream. No detached work
// survives disconnect, and no additional read is issued after a terminal event.
async fn send(reply: Option<Reply>) -> Option<(Result<Event, axum::Error>, Option<Reply>)> {
    let mut reply = reply?;
    let update = match timeout_at(reply.deadline, reply.next()).await {
        Ok(Ok(update)) => update,
        Ok(Err(code)) => Update::Error { code },
        Err(_elapsed) => Update::Error { code: "timeout" },
    };
    let next = matches!(update, Update::Text { .. }).then_some(reply);
    Some((Event::default().json_data(update), next))
}
