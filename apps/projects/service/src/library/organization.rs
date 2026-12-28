//! Organization is shared Library metadata, not part of file or revision history.
use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::StatusCode;
use axum::{Json, Router, routing::patch};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ApiError, Library, Profile, store};

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Organization {
    stage: Option<Stage>,
    priority: Priority,
    status: Status,
}

#[derive(Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case", no_pg_array)]
pub(super) enum Stage {
    Idea,
    Design,
    Preparing,
    Testing,
    Ready,
}

impl Stage {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Idea => "idea",
            Self::Design => "design",
            Self::Preparing => "preparing",
            Self::Testing => "testing",
            Self::Ready => "ready",
        }
    }
}

#[derive(Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case", no_pg_array)]
pub(super) enum Priority {
    Low,
    Normal,
    High,
}

impl Priority {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Normal => "normal",
            Self::High => "high",
        }
    }
}

#[derive(Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case", no_pg_array)]
pub(super) enum Status {
    Active,
    SetAside,
    Completed,
}

impl Status {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::SetAside => "set_aside",
            Self::Completed => "completed",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "field", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Update {
    Stage {
        // Require an explicit null to clear stage, rather than allowing an omitted value.
        #[serde(deserialize_with = "Deserialize::deserialize")]
        value: Option<Stage>,
    },
    Priority {
        value: Priority,
    },
    Status {
        value: Status,
    },
}

pub(super) fn routes() -> Router<Library> {
    Router::new().route(
        "/api/projects/library/{id}/organization",
        patch(update).layer(DefaultBodyLimit::max(4096)),
    )
}

async fn update(
    State(state): State<Library>,
    _profile: Profile,
    path: Result<Path<Uuid>, PathRejection>,
    body: Result<Json<Update>, JsonRejection>,
) -> Result<Json<Organization>, ApiError> {
    let Path(project) = path.map_err(|_rejection| ApiError::not_found())?;
    let Json(change) = body.map_err(|error| {
        let status = match error {
            JsonRejection::JsonDataError(_) | JsonRejection::JsonSyntaxError(_) => {
                StatusCode::BAD_REQUEST
            }
            _ => error.status(),
        };
        ApiError(
            status,
            "Provide one valid stage, priority or status update.",
        )
    })?;
    store::set_organization(&state.pool, project, &change)
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}
