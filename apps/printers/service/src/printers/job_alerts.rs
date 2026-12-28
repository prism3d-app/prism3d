//! Machines chooses the recipients and content. A job transition only
//! appends intent; neither the session nor a settings request can send.

pub(super) mod photo;
pub(super) mod plate;
mod progress;
mod store;
#[cfg(test)]
mod tests;
pub(crate) mod worker;

use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::{HeaderMap, header};
use axum::{Json, Router, routing::get};
use prism3d_contracts::host::{
    notification_attachments_v1::Attachments,
    notifications_v1::{Destination, Grant},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::{AppState, Runtime};
use crate::error::{ApiError, ApiResult, internal, unread_body};
pub(super) use progress::note_progress;
pub(super) use store::{Event, enqueue};

// Bound per-event fan-out and the size of a single job transaction.
const MAX_DESTINATIONS: usize = 16;
// A short admin template plus at most 128 Unicode scalars from the saved
// printer label stays well inside Host's 4096-byte text limit.
const TEMPLATE_BYTES: usize = 512;
const LABEL_CHARS: usize = 128;
const PRINTER: &str = "{printer}";

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    pub(crate) id: Uuid,
    pub(crate) revision: Uuid,
}

impl Selection {
    pub(crate) fn destination(&self) -> Destination {
        Destination {
            id: self.id.into(),
            revision: self.revision.into(),
        }
    }
}

pub(crate) fn valid_destinations(destinations: &[Selection]) -> bool {
    let mut ids = std::collections::HashSet::new();
    destinations.len() <= MAX_DESTINATIONS
        && destinations.iter().all(|target| ids.insert(target.id))
}

pub(crate) fn valid_template(template: &str, additional: Option<&str>) -> bool {
    if template.len() > TEMPLATE_BYTES
        || template.trim().is_empty()
        || template.chars().any(char::is_control)
    {
        return false;
    }
    let text = template.replacen(PRINTER, "", 1);
    let text = match additional {
        Some(marker) => text.replacen(marker, "", 1),
        None => text,
    };
    !text.contains(['{', '}'])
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
    #[sqlx(json)]
    progress: progress::Policy,
    #[sqlx(json)]
    photos: Vec<Selection>,
    plate_check_enabled: bool,
}

impl Policy {
    fn valid(&self) -> bool {
        valid_destinations(&self.destinations)
            && self.progress.valid()
            && valid_destinations(&self.photos)
            && self
                .photos
                .iter()
                .all(|photo| self.destinations.contains(photo))
            && [&self.started, &self.failed, &self.finished]
                .into_iter()
                .flatten()
                .all(|template| valid_template(template, None))
    }
}

pub(crate) fn render(template: &str, printer: &str) -> String {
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

pub(crate) struct Sender {
    pub(crate) host: Box<dyn Attachments>,
    pub(crate) grant: Grant,
}

pub(crate) struct Alerts {
    pub(crate) sender: Arc<Sender>,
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
    pub fn with_job_alerts(mut self, host: Box<dyn Attachments>, grant: Grant) -> Self {
        let sender = Arc::new(Sender { host, grant });
        let task = tokio::spawn(worker::run(
            self.0.pool.clone(),
            sender.clone(),
            self.0.sessions.alert_photos(),
            self.0.cameras.clone(),
        ));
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

#[derive(Serialize)]
struct Settings {
    #[serde(flatten)]
    policy: Policy,
    photo_destinations: Vec<Selection>,
}

type Response = ([(header::HeaderName, &'static str); 1], Json<Settings>);

fn response(policy: Policy, eligible: Vec<Destination>) -> Response {
    let photo_destinations = eligible
        .into_iter()
        .map(|target| Selection {
            id: target.id.into(),
            revision: target.revision.into(),
        })
        .collect();
    (
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(Settings {
            policy,
            photo_destinations,
        }),
    )
}

async fn photo_destinations(state: &AppState) -> ApiResult<Vec<Destination>> {
    let Some(alerts) = &state.job_alerts else {
        return Ok(Vec::new());
    };
    let sender = &alerts.sender;
    sender
        .host
        .photo_destinations(&sender.grant)
        .await
        .map_err(|error| {
            tracing::warn!(%error, "could not check printer photo destinations");
            UNAVAILABLE
        })
}

async fn read(State(state): State<AppState>) -> ApiResult<Response> {
    let policy = store::read(&state.pool)
        .await
        .map_err(internal("read job alerts"))?;
    Ok(response(policy, photo_destinations(&state).await?))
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
            reason: "Check job alert templates, thresholds and destination selections.",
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
    let eligible = photo_destinations(&state).await?;
    if policy
        .photos
        .iter()
        .any(|photo| !eligible.contains(&photo.destination()))
    {
        return Err(ApiError::CodedConflict {
            code: "notification_photo_destination_changed",
            reason: "Reload the enabled photo destinations.",
        });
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
    Ok(response(saved, eligible))
}

const UNAVAILABLE: ApiError = ApiError::Unavailable("Notification destinations unavailable.");
