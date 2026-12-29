//! Compare an exact prepared plate with previously saved server slices.

mod store;

use std::num::NonZeroU32;

use axum::Json;
use axum::extract::rejection::{PathRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use prism3d_contracts::slicer_v2::Format;
use serde::{Deserialize, Deserializer, Serialize, de};
use uuid::Uuid;

use super::ServerSlice;
use crate::Profile;
use crate::library::{ApiError, Library};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::library) struct Selection {
    #[serde(deserialize_with = "lowercase_digest")]
    input_sha256: [u8; 32],
    number: NonZeroU32,
    format: Format,
}

fn lowercase_digest<'de, D: Deserializer<'de>>(value: D) -> Result<[u8; 32], D::Error> {
    let hex = String::deserialize(value)?;
    let mut digest = [0; 32];
    if hex.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return Err(de::Error::custom("expected lowercase SHA-256 hex"));
    }
    hex::decode_to_slice(hex, &mut digest).map_err(de::Error::custom)?;
    Ok(digest)
}

#[derive(Serialize)]
pub(in crate::library) struct History {
    previous: Vec<Previous>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Previous {
    revision_id: Uuid,
    file_name: String,
    revision: i32,
    recipe: sqlx::types::Json<ServerSlice>,
}

pub(in crate::library) async fn show(
    State(state): State<Library>,
    _profile: Profile,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    query: Result<Query<Selection>, QueryRejection>,
) -> Result<Json<History>, ApiError> {
    let Path((project, revision)) = path.map_err(|_rejection| ApiError::not_found())?;
    let Query(selection) = query.map_err(|_rejection| {
        ApiError::invalid(
            "Give the prepared plate digest, positive plate number and output format.",
        )
    })?;
    let previous = store::previous(&state.pool, project, revision, selection).await?;
    Ok(Json(History { previous }))
}
