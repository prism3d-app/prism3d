//! A single, stateless model turn. Only the browser can apply a proposal
//! to its current CAD session (ADR 0033).

mod anthropic;
mod completions;
mod continuation;
mod gemini;
mod input;
mod provider;
mod responses;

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
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout_at};
use uuid::Uuid;

use super::http::no_store;
use super::provider::Kind;
use super::reach::{Failure, READING_TIMES, events::Events};
use super::store::{self, Saved};
use crate::app::{AppState, Identity, SignedIn};
use crate::error::{ApiError, ApiResult, internal};
use crate::{Host, Reach, SettingsKey};
use completions::Completions;
use completions::unique_json;
use input::Turn;

const INVALID: &str = "unreadable_answer";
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
    #[serde(skip_serializing_if = "Option::is_none")]
    continuation: Option<String>,
}

fn call(id: String, name: String, arguments: &str) -> Result<Call, &'static str> {
    parse_call(id, name, arguments).map_err(responses::Error::code)
}

fn parse_call(id: String, name: String, arguments: &str) -> Result<Call, responses::Error> {
    if !valid_id(&id) || arguments.len() > MAX_FIELD {
        return Err(responses::Error::Invalid);
    }
    let name = Tool::deserialize(Value::String(name))?;
    let Value::Object(arguments) = unique_json(arguments)? else {
        return Err(responses::Error::Invalid);
    };
    Ok(Call {
        id,
        name,
        arguments,
        continuation: None,
    })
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

const INVALID_TURN: ApiError = ApiError::CodedRefusal {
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
        _ => INVALID_TURN,
    })?;
    if !turn.valid() {
        return Err(INVALID_TURN);
    }
    let access = Access {
        caller,
        state,
        provider: turn.provider,
        revision: turn.revision,
        model: turn.model.clone(),
    };
    let selected = access.selected().await?;
    let request = provider::prepare(&access, &selected, &turn).await?;
    let deadline = Instant::now() + access.state.ai_reach.timeout * READING_TIMES;
    let reply = Reply::start(access, request, deadline);
    Ok(Sse::new(stream::unfold(Some(reply), send)).into_response())
}

struct Access {
    state: AppState,
    caller: SignedIn,
    provider: Uuid,
    revision: DateTime<Utc>,
    model: String,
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

struct Reply {
    access: Arc<Access>,
    deadline: Instant,
    text: mpsc::Receiver<String>,
    task: JoinHandle<Result<Update, &'static str>>,
}

impl Drop for Reply {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Reply {
    fn start(access: Access, request: provider::Request, deadline: Instant) -> Self {
        let access = Arc::new(access);
        // One delta of lookahead. A slow browser stalls reads, but never
        // the independent deadline or revocation checks in the same task.
        let (sender, text) = mpsc::channel(1);
        let task = tokio::spawn(run(access.clone(), request, sender, deadline));
        Self {
            access,
            deadline,
            text,
            task,
        }
    }

    async fn next(&mut self) -> Result<Update, &'static str> {
        let update = match self.text.recv().await {
            Some(text) => Update::Text { text },
            None => (&mut self.task)
                .await
                .map_err(|_failed| "provider_error")??,
        };
        // A queued delta or proposal must not outlive its authorization.
        self.access.check().await?;
        if Instant::now() >= self.deadline {
            return Err("timeout");
        }
        Ok(update)
    }
}

async fn run(
    access: Arc<Access>,
    request: provider::Request,
    sender: mpsc::Sender<String>,
    deadline: Instant,
) -> Result<Update, &'static str> {
    let read = async {
        let events = request.open(&access).await?;
        let kind = request.kind;
        drop(request);
        receive(events, sender, kind, &access).await
    };
    tokio::pin!(read);
    let monitor = async {
        loop {
            tokio::time::sleep(ACCESS_INTERVAL).await;
            access.check().await?;
        }
    };
    tokio::select! {
        biased;
        () = tokio::time::sleep_until(deadline) => Err("timeout"),
        stopped = monitor => stopped,
        result = &mut read => result,
    }
}

async fn receive(
    mut events: Events,
    sender: mpsc::Sender<String>,
    kind: Kind,
    access: &Access,
) -> Result<Update, &'static str> {
    let mut parser = Parser::new(kind);
    loop {
        match parser
            .next(&mut events)
            .await
            .map_err(|code| provider::plan_code(kind, code))?
        {
            Some(Update::Text { text }) => {
                sender.send(text).await.map_err(|_closed| "cancelled")?
            }
            Some(finished) => return parser.finish(finished, access),
            None => {}
        }
    }
}

enum Parser {
    Completions(Completions),
    Responses(responses::Responses),
    Anthropic(anthropic::Anthropic),
    Gemini(gemini::Gemini),
}

impl Parser {
    fn new(kind: Kind) -> Self {
        match kind {
            Kind::Xai | Kind::OpenaiCompatible => Self::Completions(Completions::default()),
            Kind::Chatgpt | Kind::Openai => Self::Responses(responses::Responses::default()),
            Kind::Anthropic => Self::Anthropic(anthropic::Anthropic::default()),
            Kind::Gemini => Self::Gemini(gemini::Gemini::default()),
        }
    }

    async fn next(&mut self, events: &mut Events) -> Result<Option<Update>, &'static str> {
        // Gemini can send the final text and stop signal in a single part.
        if let Self::Gemini(parser) = self
            && let Some(done) = parser.pending()
        {
            return Ok(Some(done));
        }
        let data = events.next().await.map_err(Failure::code)?;
        match self {
            Self::Completions(parser) => parser.accept(&data),
            Self::Responses(parser) => parser.accept(&data).map_err(responses::Error::code),
            Self::Anthropic(parser) => parser.accept(&data),
            Self::Gemini(parser) => parser.accept(&data),
        }
    }

    fn finish(&mut self, mut update: Update, access: &Access) -> Result<Update, &'static str> {
        let private = match self {
            Self::Completions(_) => None,
            Self::Responses(parser) => parser.continuation(),
            Self::Anthropic(parser) => parser.continuation(),
            Self::Gemini(parser) => parser.continuation(),
        };
        if let Update::Done {
            call: Some(call), ..
        } = &mut update
            && let Some(data) = private
        {
            call.continuation = Some(access.seal(call, &data)?);
        }
        Ok(update)
    }
}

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
