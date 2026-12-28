//! Note access is separate from shared project access and revision history.
mod store;

use std::{fmt, marker::PhantomData};

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, patch};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

use super::{ApiError, Library, Profile};

const COLLECTION: &str = "/api/projects/library/{id}/notes";
const MAX_TEXT_BYTES: usize = 4_000;
// Leave room to send the full note even if JSON escapes each character.
const MAX_REQUEST_BYTES: usize = 32 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize, sqlx::Type)]
#[sqlx(transparent)]
struct NoteId(Uuid);

#[derive(Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case", no_pg_array)]
enum Visibility {
    Personal,
    Workspace,
}

impl Visibility {
    const fn as_str(&self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Workspace => "workspace",
        }
    }
}

#[derive(Serialize)]
struct Note {
    id: NoteId,
    text: String,
    visibility: Visibility,
    is_author: bool,
    created_at: DateTime<Utc>,
}

#[derive(Serialize)]
struct Notes {
    notes: Vec<Note>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewNote {
    text: String,
}

impl NewNote {
    fn text(&self) -> Result<&str, ApiError> {
        let text = self.text.trim();
        if text.is_empty() || text.len() > MAX_TEXT_BYTES || text.contains('\0') {
            return Err(ApiError::invalid(
                "Enter note text of up to 4,000 bytes without null characters.",
            ));
        }
        Ok(text)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VisibilityChange {
    visibility: Visibility,
}

// Struct derivation also accepts positional sequences. Require named fields
// without first collecting into a map that would drop duplicate keys.
struct NoteObject<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for NoteObject<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = NoteObject<T>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an object with named fields")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(NoteObject)
            }
        }

        deserializer.deserialize_map(ObjectVisitor(PhantomData))
    }
}

pub(super) fn routes() -> Router<Library> {
    Router::new()
        .route(COLLECTION, get(list).post(create))
        .route(
            "/api/projects/library/{id}/notes/{note}",
            patch(set_visibility),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

async fn list(
    State(state): State<Library>,
    profile: Profile,
    path: Result<Path<Uuid>, PathRejection>,
) -> Result<Json<Notes>, ApiError> {
    let Path(project) = path.map_err(|_rejection| ApiError::not_found())?;
    let notes = store::list(&state.pool, project, profile)
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(Notes { notes }))
}

async fn create(
    State(state): State<Library>,
    profile: Profile,
    path: Result<Path<Uuid>, PathRejection>,
    body: Result<Json<NoteObject<NewNote>>, JsonRejection>,
) -> Result<(StatusCode, Json<Note>), ApiError> {
    let Path(project) = path.map_err(|_rejection| ApiError::not_found())?;
    let note = input(body)?;
    let note = store::create(&state.pool, project, profile, note.text()?)
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok((StatusCode::CREATED, Json(note)))
}

async fn set_visibility(
    State(state): State<Library>,
    profile: Profile,
    path: Result<Path<(Uuid, NoteId)>, PathRejection>,
    body: Result<Json<NoteObject<VisibilityChange>>, JsonRejection>,
) -> Result<Json<Note>, ApiError> {
    let Path((project, note)) = path.map_err(|_rejection| ApiError::not_found())?;
    let change = input(body)?;
    store::set_visibility(&state.pool, project, note, profile, change.visibility)
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

fn input<T>(body: Result<Json<NoteObject<T>>, JsonRejection>) -> Result<T, ApiError> {
    body.map(|Json(NoteObject(value))| value).map_err(|error| {
        let status = match error {
            JsonRejection::JsonDataError(_) | JsonRejection::JsonSyntaxError(_) => {
                StatusCode::BAD_REQUEST
            }
            _ => error.status(),
        };
        ApiError(status, "Provide a valid note or note visibility.")
    })
}
