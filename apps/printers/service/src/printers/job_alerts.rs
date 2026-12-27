//! Machines chooses the recipients and content. A job transition only
//! appends intent; neither the session nor a settings request can send.

mod store;
#[cfg(test)]
mod tests;
mod worker;

use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::{HeaderMap, header};
use axum::{Json, Router, routing::get};
use prism3d_contracts::host::notifications_v1::{Destination, Grant, Notifications};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::{AppState, Runtime};
use crate::error::{ApiError, ApiResult, internal, unread_body};
pub(super) use store::enqueue;

// Bound per-event fan-out and the size of a single job transaction.
const MAX_DESTINATIONS: usize = 16;
// A short admin template plus at most 128 Unicode scalars from the saved
// printer label stays well inside Host's 4096-byte text limit.
const TEMPLATE_BYTES: usize = 512;
const LABEL_CHARS: usize = 128;
const PRINTER: &str = "{printer}";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    id: Uuid,
    revision: Uuid,
}

impl Selection {
    fn destination(&self) -> Destination {
        Destination {
            id: self.id.into(),
            revision: self.revision.into(),
        }
    }
}

#[derive(Deserialize, Serialize, sqlx::FromRow)]
#[serde(deny_unknown_fields)]
struct Policy {
    revision: Uuid,
    #[sqlx(json)]
    destinations: Vec<Selection>,
    started: Option<String>,
    failed: Option<String>,
    finished: Option<String>,
}

impl Policy {
    fn valid(&self) -> bool {
        let mut ids = std::collections::HashSet::new();
        self.destinations.len() <= MAX_DESTINATIONS
            && self.destinations.iter().all(|target| ids.insert(target.id))
            && [&self.started, &self.failed, &self.finished]
                .into_iter()
                .flatten()
                .all(|template| {
                    template.len() <= TEMPLATE_BYTES
                        && !template.trim().is_empty()
                        && !template.chars().any(char::is_control)
                        && !template.replacen(PRINTER, "", 1).contains(['{', '}'])
                })
    }
}

fn render(template: &str, printer: &str) -> String {
    let label: String = printer
        .chars()
        .take(LABEL_CHARS)
        .filter(|c| !c.is_control())
        .collect();
    let label = if label.trim().is_empty() {
        "Printer"
    } else {
        &label
    };
    template.replace(PRINTER, label)
}

struct Sender {
    host: Box<dyn Notifications>,
    grant: Grant,
}

pub(crate) struct Alerts {
    sender: Arc<Sender>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Alerts {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Runtime {
    /// Attach the release's Machines-only notification registration. The
    /// worker belongs to the runtime and never owns a session or its locks.
    #[must_use]
    pub fn with_job_alerts(mut self, host: Box<dyn Notifications>, grant: Grant) -> Self {
        let sender = Arc::new(Sender { host, grant });
        let task = tokio::spawn(worker::run(self.0.pool.clone(), sender.clone()));
        self.0.job_alerts = Some(Arc::new(Alerts { sender, task }));
        self
    }
}

pub(crate) fn routes() -> Router<AppState> {
    // Enough for all templates and UUID pairs, not an attachment.
    const MAX_EDIT: usize = 8192;
    Router::new()
        .route("/api/printers/job-alerts", get(read).put(save))
        .layer(DefaultBodyLimit::max(MAX_EDIT))
}

type Response = ([(header::HeaderName, &'static str); 1], Json<Policy>);

fn response(policy: Policy) -> Response {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(policy))
}

async fn read(State(state): State<AppState>) -> ApiResult<Response> {
    store::read(&state.pool)
        .await
        .map(response)
        .map_err(internal("read job alerts"))
}

async fn save(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<Policy>, JsonRejection>,
) -> ApiResult<Response> {
    let Json(policy) = body.map_err(unread_body)?;
    if !policy.valid() {
        return Err(ApiError::CodedRefusal {
            code: "invalid_job_alerts",
            reason: "Check job alert templates and destination selections.",
        });
    }
    // Check the submitted references before taking either writer. Host
    // independently fences the exact revision again when dispatching.
    if !policy.destinations.is_empty() {
        let sender = &state.job_alerts.as_ref().ok_or(UNAVAILABLE)?.sender;
        let enabled = sender
            .host
            .destinations(&sender.grant)
            .await
            .map_err(|error| {
                tracing::warn!(%error, "could not check job alert destinations");
                UNAVAILABLE
            })?;
        if policy
            .destinations
            .iter()
            .any(|d| !enabled.contains(&d.destination()))
        {
            return Err(ApiError::CodedConflict {
                code: "notification_destination_changed",
                reason: "Reload the enabled notification destinations.",
            });
        }
    }
    let (mut tx, _grant) = state.admin_write(&headers).await?;
    let saved = store::save(&mut tx, policy)
        .await
        .map_err(internal("save job alerts"))?
        .ok_or(ApiError::CodedConflict {
            code: "job_alerts_changed",
            reason: "Reload the job alert settings.",
        })?;
    tx.commit().await.map_err(internal("commit job alerts"))?;
    Ok(response(saved))
}

const UNAVAILABLE: ApiError = ApiError::Unavailable("Notification destinations unavailable.");
