//! Workspace inserts the verified caller after trusted proxy admission.
//! Slicer interprets no identity headers, cookies or browser-supplied owner.

use std::{sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    body::{Body as StreamBody, Bytes},
    extract::{
        DefaultBodyLimit, FromRequest, Multipart, Path, Request, State, rejection::JsonRejection,
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use prism3d_contracts::{
    host::identity_v1::Caller,
    slicer_v2::{Encoding, PlateId, Settings},
    storage::objects_v1::{ByteStream, Operation, StorageError},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::Uuid;

use crate::{
    Error, Jobs, Lookup,
    model::{
        self, Attempt, Change, Checksum, Job, JobId, Phase, PlateStatus, Printer, Profile, Server,
    },
};

// Bound metadata and multipart framing separately from the plate budget.
const METADATA: usize = 256 * 1024;
// One default and up to 16 distinct native selections, plus framing.
const PLAN: usize = (model::PLATES + 1) * model::SETTINGS_BYTES + METADATA;
mod archive;
mod browser;
mod save;
mod upload;
pub use browser::browser_routes;
type User = Extension<Arc<Caller>>;
type Body<T> = Result<Json<T>, JsonRejection>;

/// Private API. The release must authenticate requests before creating the
/// extension; the access port then rechecks it for each operation.
pub fn routes(jobs: Arc<Jobs>) -> Router {
    let api = Router::new()
        .route("/preferred", post(preferred).put(prefer))
        .route("/profiles", get(profiles))
        .route("/availability", post(availability))
        .route("/jobs/file", post(file))
        .route("/jobs/{job}", get(status).post(change))
        .route("/jobs/{job}/{plate}/download", get(download))
        .route("/results/download", archive::route())
        .route("/jobs/{job}/{plate}/save", post(save::library))
        .route("/results/save", post(save::library_batch))
        .layer(DefaultBodyLimit::max(METADATA))
        .route(
            "/results/save-device",
            post(save::device_batch).layer(DefaultBodyLimit::max(model::INPUT_BYTES + METADATA)),
        )
        .route(
            "/jobs/{job}/{plate}/save-device",
            post(save::device).layer(DefaultBodyLimit::max(model::INPUT_BYTES + METADATA)),
        )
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
    #[error("browser engine preference changed")]
    StalePreference,
    #[error("slice upload timed out")]
    Timeout,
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
            Self::StalePreference => (S::PRECONDITION_FAILED, "stale_preference"),
            Self::Timeout => (S::REQUEST_TIMEOUT, "upload_timeout"),
            Self::Domain(Error::SaveTimeout) => (S::REQUEST_TIMEOUT, "save_timeout"),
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

async fn profiles(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
) -> Result<Json<Vec<Profile>>, ApiError> {
    Ok(Json(jobs.profiles(&user).await?))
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

async fn status(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path(id): Path<Uuid>,
) -> Result<Json<Status>, ApiError> {
    Ok(Json(jobs.status(&user, JobId(id)).await?.into()))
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
    let body = futures_util::stream::try_unfold(output.stream, |mut stream| async move {
        let mut block = vec![0; 64 * 1024];
        let size = stream.read(&mut block).await?;
        block.truncate(size);
        Ok::<_, StorageError>((size != 0).then_some((Bytes::from(block), stream)))
    });
    Ok((
        [
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        StreamBody::from_stream(body),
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
    settings: Option<Settings>,
    input_bytes: u64,
    checksum: Checksum,
}

async fn submit(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    request: Request,
) -> Result<Json<Status>, ApiError> {
    require_upload_marker(request.headers())?;
    let _permit = jobs.upload.try_acquire().or(Err(Error::Busy))?;
    let (request, plates) = upload::receive(&jobs, &user, request).await?;
    Ok(Json(jobs.accept(&user, request, plates).await?.into()))
}

fn require_upload_marker(headers: &HeaderMap) -> Result<(), Error> {
    // Multipart can otherwise be posted by a cross-origin HTML form.
    if !headers.get_all("x-prism3d-upload").iter().eq(["1"]) {
        return Err(Error::Forbidden);
    }
    Ok(())
}

async fn read(
    jobs: &Jobs,
    user: &Caller,
    mut upload: Multipart,
) -> Result<(model::Request, Vec<crate::files::Staged>), ApiError> {
    let mut field = upload.next_field().await?.ok_or(Error::Invalid)?;
    if field.name() != Some("plan") {
        return Err(Error::Invalid.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await? {
        if chunk.len() > PLAN - bytes.len() {
            return Err(Error::Limit.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    drop(field);
    let plan: Plan = serde_json::from_slice(&bytes)?;
    if plan.plates.len() > model::PLATES {
        return Err(Error::Limit.into());
    }
    let descriptions = plan
        .plates
        .into_iter()
        .map(|item| {
            PlateStatus::describe(
                item.id,
                item.encoding,
                item.settings
                    .unwrap_or_else(|| plan.request.settings.clone()),
                item.input_bytes,
                item.checksum,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    jobs.preflight(user, &plan.request, &descriptions).await?;
    let mut plates = Vec::new();
    for selection in descriptions {
        let field = upload.next_field().await?.ok_or(Error::Invalid)?;
        if field.name() != Some(selection.id.0.to_string().as_str()) {
            return Err(Error::Invalid.into());
        }
        let mut source = Field {
            field,
            block: Bytes::new(),
        };
        plates.push(jobs.stage(selection, &mut source).await?);
    }
    if upload.next_field().await?.is_some() {
        return Err(Error::Invalid.into());
    }
    Ok((plan.request, plates))
}

struct Field<'a> {
    field: axum::extract::multipart::Field<'a>,
    block: Bytes,
}

impl Field<'_> {
    async fn next(&mut self, buffer: &mut [u8]) -> Result<usize, StorageError> {
        while self.block.is_empty() {
            let Some(chunk) = self.field.chunk().await.or(Err(StorageError::Unverified))? else {
                return Ok(0);
            };
            self.block = chunk;
        }
        let n = buffer.len().min(self.block.len());
        buffer[..n].copy_from_slice(&self.block.split_to(n));
        Ok(n)
    }
}

impl ByteStream for Field<'_> {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(self.next(buffer))
    }
}
