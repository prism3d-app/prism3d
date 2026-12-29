use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::{FromRequest, Multipart, Path, Request, State},
};
use prism3d_contracts::slicer_v2::{
    PlateId,
    publication::{LibraryBatch, SavedBatch},
};
use uuid::Uuid;

use super::{ApiError, Body, User, require_upload_marker};
use crate::{
    Error, Jobs,
    model::{JobId, RevisionId},
    ports::{Batch, DeviceSaved, Save},
};

pub(super) async fn library(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path((job, plate)): Path<(Uuid, Uuid)>,
    body: Body<Save>,
) -> Result<Json<RevisionId>, ApiError> {
    Ok(Json(
        jobs.save(&user, JobId(job), PlateId(plate), body?.0)
            .await?,
    ))
}

pub(super) async fn device(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    Path((job, plate)): Path<(Uuid, Uuid)>,
    request: Request,
) -> Result<Json<DeviceSaved>, ApiError> {
    let upload = receive(request).await?;
    Ok(Json(
        jobs.save_device(&user, JobId(job), PlateId(plate), upload)
            .await?,
    ))
}

pub(super) async fn library_batch(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    body: Body<LibraryBatch>,
) -> Result<Json<SavedBatch>, ApiError> {
    Ok(Json(jobs.save_batch(&user, Batch::Library(body?.0)).await?))
}

pub(super) async fn device_batch(
    State(jobs): State<Arc<Jobs>>,
    Extension(user): User,
    request: Request,
) -> Result<Json<SavedBatch>, ApiError> {
    let upload = receive(request).await?;
    Ok(Json(jobs.save_batch(&user, Batch::Device(upload)).await?))
}

async fn receive(request: Request) -> Result<Multipart, ApiError> {
    require_upload_marker(request.headers())?;
    Ok(Multipart::from_request(request, &())
        .await
        .or(Err(Error::Invalid))?)
}
