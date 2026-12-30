use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    middleware,
    routing::get,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ApiError, Body, User, admit};
use crate::{
    Error, Slicer,
    ports::Scope,
    store::{Enabled, Store},
};

/// Mount behind Workspace's private request check, even without server engines.
pub fn browser_routes(slicer: Option<Arc<Slicer>>) -> Router {
    // 64 identifiers of up to 128 bytes, plus scope, revision and JSON framing.
    const LIMIT: usize = 16 * 1024;
    Router::new()
        .route("/api/slicer/browser-engines", get(read).put(save))
        .layer(DefaultBodyLimit::max(LIMIT))
        .layer(middleware::from_fn(admit))
        .with_state(slicer)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Preference {
    profile_scope: Uuid,
    revision: Uuid,
    enabled: Enabled,
}

async fn store(slicer: &Slicer) -> Result<&Store, Error> {
    slicer.store().await.map_err(|error| {
        tracing::warn!(%error, "browser engine preferences unavailable");
        Error::Dependency
    })
}

async fn read(
    State(slicer): State<Option<Arc<Slicer>>>,
    Extension(user): User,
) -> Result<Json<Preference>, ApiError> {
    let slicer = slicer.ok_or(Error::Dependency)?;
    let hold = crate::admit(slicer.access.as_ref(), &user, Scope::BrowserEngines).await?;
    let (revision, enabled) = store(&slicer).await?.browser_engines(hold.owner).await?;
    Ok(Json(Preference {
        profile_scope: hold.owner.0,
        revision,
        enabled,
    }))
}

async fn save(
    State(slicer): State<Option<Arc<Slicer>>>,
    Extension(user): User,
    body: Body<Preference>,
) -> Result<Json<Preference>, ApiError> {
    let slicer = slicer.ok_or(Error::Dependency)?;
    let hold = crate::admit(slicer.access.as_ref(), &user, Scope::BrowserEngines).await?;
    let Json(mut draft) = body?;
    // This is a precondition on the signed-in profile, never the key used for a write.
    if draft.profile_scope != hold.owner.0 {
        return Err(ApiError::StalePreference);
    }
    draft.revision = store(&slicer)
        .await?
        .save_browser_engines(hold.owner, draft.revision, &draft.enabled)
        .await?
        .ok_or(ApiError::StalePreference)?;
    Ok(Json(draft))
}
