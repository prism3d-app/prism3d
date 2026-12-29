use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::{FromRequest, Multipart, Path, Request, State},
};
use prism3d_contracts::slicer_v2::PlateId;
use uuid::Uuid;

use super::{ApiError, Body, User, require_upload_marker};
use crate::{
    Error, Jobs,
    model::{JobId, RevisionId},
    ports::{DeviceSaved, Save},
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
    require_upload_marker(request.headers())?;
    let upload = Multipart::from_request(request, &())
        .await
        .or(Err(Error::Invalid))?;
    Ok(Json(
        jobs.save_device(&user, JobId(job), PlateId(plate), upload)
            .await?,
    ))
}
