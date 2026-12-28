//! Starting a Library project saves intent without publishing any bytes.
use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router, routing::post};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::store::starter::{StartId, Starter};
use super::{ApiError, Library, Profile, credential_free_http_url, intake, settings, working};
use crate::MAX_IMPORT_TEXT_BYTES;
use crate::database::Transaction;

// Allow the bounded metadata and its JSON escaping without enabling upload-sized bodies.
const BODY_BYTES: usize = 96 * 1024;
// Use the same title limit as grouped starts and snapshot forks.
const TITLE_CHARACTERS: usize = 160;

pub(super) fn routes() -> Router<Library> {
    Router::new().route(
        "/api/projects/library/start",
        post(project).layer(DefaultBodyLimit::max(BODY_BYTES)),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    start_id: StartId,
    location_id: Uuid,
    title: Option<String>,
    source_url: Option<String>,
    creator: Option<String>,
    license: Option<String>,
}

#[derive(Serialize)]
struct Receipt {
    project_id: Uuid,
}

impl Request {
    fn validate(&self) -> Result<Starter<'_>, ApiError> {
        let source_url = text(self.source_url.as_deref())?;
        let url = source_url.map(parse_url).transpose()?;
        let title = match trim(self.title.as_deref()) {
            Some(title) if title.chars().count() <= TITLE_CHARACTERS && !title.contains('\0') => {
                title.to_owned()
            }
            Some(_) => return Err(ApiError::invalid("Choose a title of 1 to 160 characters.")),
            // Derive a bounded display title even from a very long host name.
            None => url
                .as_ref()
                .and_then(url::Url::host_str)
                .ok_or_else(|| ApiError::invalid("Give the project a title or a source address."))?
                .chars()
                .take(TITLE_CHARACTERS)
                .collect(),
        };
        Ok(Starter {
            location_id: self.location_id,
            title,
            source_url,
            creator: text(self.creator.as_deref())?,
            license: text(self.license.as_deref())?,
        })
    }
}

fn trim(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn text(value: Option<&str>) -> Result<Option<&str>, ApiError> {
    let value = trim(value);
    if value.is_some_and(|v| v.len() > MAX_IMPORT_TEXT_BYTES || v.contains('\0')) {
        return Err(ApiError::invalid(
            "Use at most 4096 bytes per project detail.",
        ));
    }
    Ok(value)
}

fn parse_url(value: &str) -> Result<url::Url, ApiError> {
    credential_free_http_url(value)
        .ok_or_else(|| ApiError::invalid("Use a web address without credentials."))
}

async fn project(
    State(state): State<Library>,
    profile: Profile,
    headers: HeaderMap,
    body: Result<Json<Request>, JsonRejection>,
) -> Result<(StatusCode, Json<Receipt>), ApiError> {
    if !headers.get_all("X-Prism3D-Mutation").iter().eq(["1"]) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Open Projects to start a project.",
        ));
    }
    intake::check_scope(&headers, profile)?;
    let Json(request) =
        body.map_err(|error| ApiError(error.status(), "Send valid project details."))?;
    let starter = request.validate()?;
    let intent = starter.intent()?;
    let mut tx = state.pool.begin().await?;
    if let Some(project_id) = intent.replay(&mut tx, profile, request.start_id).await? {
        return Ok((StatusCode::OK, Json(Receipt { project_id })));
    }

    let admitted = match admit(&state, &mut tx, starter.location_id).await {
        Err(error) if error.0 == StatusCode::INTERNAL_SERVER_ERROR => return Err(error),
        result => result,
    };
    // Serialize receipt creation as in intake, without holding the settings lock
    // during admission. A successful concurrent request takes precedence.
    settings::lock(&mut tx).await?;
    if let Some(project_id) = intent.replay(&mut tx, profile, request.start_id).await? {
        return Ok((StatusCode::OK, Json(Receipt { project_id })));
    }
    admitted?;

    let project_id = starter
        .insert(&mut tx, profile, request.start_id, &intent)
        .await?;
    // Initialize the organization baseline for reviewed attaches and snapshots.
    // Unlike working::commit, this does not publish a working directory.
    working::mark(&state, &mut tx, project_id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(Receipt { project_id })))
}

async fn admit(state: &Library, tx: &mut Transaction<'_>, location: Uuid) -> Result<(), ApiError> {
    settings::reserve(tx, location).await?;
    settings::backend(tx, state, location)
        .await?
        .confirm_binding()
        .await
}
