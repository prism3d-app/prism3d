//! Workspace inserts the verified caller after trusted proxy admission.
//! Slicer interprets no identity headers, cookies or browser-supplied owner.

use std::{sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Multipart, Path, Request, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use prism3d_contracts::{host::identity_v1::Caller, slicer_v1::PlateId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::Uuid;

use crate::{
    Error, Jobs, Lookup,
    model::{self, Attempt, Change, Encoding, Job, JobId, Phase, Printer, Server, Upload},
    ports::Save,
};

// Bound metadata and multipart framing separately from the plate budget.
const METADATA: usize = 256 * 1024;
// One default and up to 16 distinct native selections, plus framing.
const PLAN: usize = (model::PLATES + 1) * model::SETTINGS_BYTES + METADATA;
// As with Library uploads, do not let an abandoned upload hold a slot forever.
const UPLOAD_TIME: Duration = Duration::from_secs(120);
type User = Extension<Arc<Caller>>;
type Body<T> = Result<Json<T>, JsonRejection>;

/// Private API. The release must authenticate requests before creating the
/// extension; the access port then rechecks it for each operation.
pub fn routes(jobs: Arc<Jobs>) -> Router {
    let api = Router::new()
        .route("/preferred", post(preferred).put(prefer))
        .route("/availability", post(availability))
        .route("/jobs/file", post(file))
        .route("/jobs/{job}", post(change))
        .route("/jobs/{job}/{plate}/download", get(download))
        .route("/jobs/{job}/{plate}/save", post(save))
        .layer(DefaultBodyLimit::max(METADATA))
        .route(
            "/jobs",
            post(submit).layer(DefaultBodyLimit::max(model::INPUT_BYTES + PLAN)),
        )
        .layer(middleware::from_fn(admit))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        ))
        .with_state(jobs);
    Router::new().nest("/api/slicer", api)
}

async fn admit(request: Request, next: Next) -> Result<Response, ApiError> {
    if request.extensions().get::<Arc<Caller>>().is_none() {
        return Err(Error::Unauthorized.into());
    }
    Ok(next.run(request).await)
}

#[derive(Debug, thiserror::Error)]
enum ApiError {
    #[error(transparent)]
    Domain(#[from] Error),
    #[error("invalid request")]
    Body(#[from] JsonRejection),
    #[error("invalid plate description")]
    Plan(#[from] serde_json::Error),
    #[error("invalid plate upload")]
    Upload(#[from] axum::extract::multipart::MultipartError),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        use StatusCode as S;
        let (status, code) = match &self {
            Self::Domain(Error::Unauthorized) => (S::UNAUTHORIZED, "sign_in"),
            Self::Domain(Error::Forbidden) => (S::FORBIDDEN, "forbidden"),
            Self::Domain(Error::Missing) => (S::NOT_FOUND, "not_found"),
            Self::Domain(Error::Conflict) => (S::CONFLICT, "stale_attempt"),
            Self::Domain(Error::Unavailable(reason)) => {
                return (
                    S::UNPROCESSABLE_ENTITY,
                    Json(json!({"code":"unavailable","reason":reason})),
                )
                    .into_response();
            }
            Self::Domain(Error::Dependency) => (S::SERVICE_UNAVAILABLE, "dependency"),
            Self::Domain(Error::Limit) => (S::PAYLOAD_TOO_LARGE, "limit"),
            Self::Domain(Error::Busy) => (S::TOO_MANY_REQUESTS, "busy"),
            Self::Domain(Error::Space) => (S::INSUFFICIENT_STORAGE, "no_space"),
            Self::Domain(Error::Store(_) | Error::Document(_) | Error::Integrity) => {
                tracing::error!(%self, "slice operation failed");
                (S::INTERNAL_SERVER_ERROR, "store")
            }
            Self::Upload(error) if error.status() == S::PAYLOAD_TOO_LARGE => {
                (S::PAYLOAD_TOO_LARGE, "limit")
            }
            Self::Body(_) | Self::Plan(_) | Self::Upload(_) | Self::Domain(Error::Invalid) => {
                (S::UNPROCESSABLE_ENTITY, "invalid")
            }
        };
        (status, Json(json!({"code":code}))).into_response()
    }
}

#[derive(Serialize)]
struct Status {
    phase: Phase,
    #[serde(flatten)]
    job: Job,
}

impl From<Job> for Status {
    fn from(job: Job) -> Self {
        Self {
            phase: job.phase(),
            job,
        }
    }
}

async fn preferred(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    body: Body<Printer>,
) -> Result<Json<Server>, ApiError> {
    Ok(Json(jobs.preferred(&user, &body?.0).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preference {
    printer: Printer,
    server: Server,
}

async fn prefer(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    body: Body<Preference>,
) -> Result<Json<Server>, ApiError> {
    let choice = body?.0;
    jobs.prefer(&user, &choice.printer, choice.server).await?;
    Ok(Json(choice.server))
}

async fn availability(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    body: Body<model::Request>,
) -> Result<Json<Value>, ApiError> {
    let availability = jobs.availability(&user, &body?.0).await?;
    Ok(Json(
        json!({"availability":availability,"retention_seconds":model::RETENTION.num_seconds()}),
    ))
}

#[derive(Serialize)]
struct Match {
    #[serde(flatten)]
    status: Status,
    current: Vec<PlateId>,
}

async fn file(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    body: Body<Lookup>,
) -> Result<Json<Vec<Match>>, ApiError> {
    let lookup = body?.0;
    let jobs = jobs.for_file(&user, lookup.source).await?;
    Ok(Json(
        jobs.into_iter()
            .map(|job| Match {
                current: lookup.current(&job),
                status: job.into(),
            })
            .collect(),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    attempt: Attempt,
    change: Change,
}

async fn change(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path(id): Path<Uuid>,
    body: Body<Command>,
) -> Result<Json<Status>, ApiError> {
    let command = body?.0;
    Ok(Json(
        jobs.change(&user, JobId(id), command.attempt, command.change)
            .await?
            .into(),
    ))
}

async fn download(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path((job, plate)): Path<(Uuid, Uuid)>,
) -> Result<impl IntoResponse, ApiError> {
    let output = jobs.download(&user, JobId(job), PlateId(plate)).await?;
    Ok((
        [
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        output.bytes,
    ))
}

async fn save(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path((job, plate)): Path<(Uuid, Uuid)>,
    body: Body<Save>,
) -> Result<Json<model::RevisionId>, ApiError> {
    Ok(Json(
        jobs.save(&user, JobId(job), PlateId(plate), body?.0)
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    request: model::Request,
    plates: Vec<Selection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    id: PlateId,
    encoding: Encoding,
    settings: Option<prism3d_contracts::slicer_v1::Settings>,
}

async fn submit(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    headers: HeaderMap,
    upload: Multipart,
) -> Result<Json<Status>, ApiError> {
    // Multipart can otherwise be posted by a cross-origin HTML form.
    let mut markers = headers.get_all("x-prism3d-upload").iter();
    if markers.next().map(HeaderValue::as_bytes) != Some(b"1") || markers.next().is_some() {
        return Err(Error::Forbidden.into());
    }
    let _permit = jobs.upload.try_acquire().or(Err(Error::Busy))?;
    let (request, plates) = tokio::time::timeout(UPLOAD_TIME, read(upload))
        .await
        .or(Err(Error::Limit))??;
    Ok(Json(jobs.submit(&user, request, plates).await?.into()))
}

async fn read(mut upload: Multipart) -> Result<(model::Request, Vec<Upload>), ApiError> {
    let field = upload.next_field().await?.ok_or(Error::Invalid)?;
    if field.name() != Some("plan") {
        return Err(Error::Invalid.into());
    }
    let bytes = field.bytes().await?;
    if bytes.len() > PLAN {
        return Err(Error::Limit.into());
    }
    let plan: Plan = serde_json::from_slice(&bytes)?;
    if plan.plates.len() > model::PLATES {
        return Err(Error::Limit.into());
    }
    let mut plates = Vec::new();
    for selection in plan.plates {
        let field = upload.next_field().await?.ok_or(Error::Invalid)?;
        if field.name() != Some(selection.id.0.to_string().as_str()) {
            return Err(Error::Invalid.into());
        }
        plates.push(Upload {
            plate: selection.id,
            encoding: selection.encoding,
            settings: selection.settings,
            bytes: field.bytes().await?.to_vec(),
        });
    }
    if upload.next_field().await?.is_some() {
        return Err(Error::Invalid.into());
    }
    Ok((plan.request, plates))
}
