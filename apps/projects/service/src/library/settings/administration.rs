//! The current release mounts the shared Storage catalog in the Projects
//! process. Default and removal still require the Projects writer fence.

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json, Router, middleware, routing::get};
use prism3d_contracts::host::identity_v1::bind_caller_audience;
use prism3d_storage::registry::Locations;
use prism3d_storage::registry::settings::{self, Overview, Update};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::edit::Update as LibraryEdit;
use super::{ApiError, Library, PROBE_TIMEOUT, conflict, managed, store};
use crate::library::moves::tiering::{MoveTotals, move_totals};
use crate::library::{StorageSettingsAdmin, require_admin};

pub(super) fn routes() -> Router<Library> {
    Router::new().route(
        "/api/projects/storage/admin",
        get(overview)
            .put(change)
            .route_layer(middleware::from_fn(require_admin))
            .layer(DefaultBodyLimit::max(16 * 1024)),
    )
}

#[derive(Serialize)]
struct Catalog {
    #[serde(flatten)]
    storage: Overview,
    projects: Defaults,
    project_moves: MoveTotals,
}

#[derive(Serialize)]
struct Defaults {
    revision: Uuid,
    default_id: Option<Uuid>,
}

fn locations(state: &Library) -> Result<&Locations, ApiError> {
    state
        .managed_storage
        .as_ref()
        .and_then(|storage| storage.locations())
        .ok_or_else(|| ApiError::storage("resolve managed Storage"))
}

async fn overview(
    State(state): State<Library>,
    Extension(admission): Extension<StorageSettingsAdmin>,
) -> Result<Json<Catalog>, Failure> {
    let locations = locations(&state)?;
    let (issuer, audience) = bind_caller_audience();
    let caller = issuer.issue(admission);
    let identity = managed::ProxyIdentity(audience);
    let (registry, project_moves) = tokio::time::timeout(PROBE_TIMEOUT, async {
        managed::sync(&state, locations).await?;
        Ok::<_, ApiError>((
            store::read(&state.pool).await?,
            move_totals(&state.pool).await?,
        ))
    })
    .await
    .map_err(ApiError::storage_cause("read storage defaults"))??;
    let mut storage = settings::read(locations, &identity, &caller).await?;
    let store::Snapshot {
        revision,
        default_id,
    } = registry.settings;
    storage.protect(|id| {
        default_id == Some(id)
            || state
                .managed_storage
                .as_ref()
                .is_some_and(|s| s.is_initial(id.into()))
            || registry
                .locations
                .iter()
                .any(|row| row.id == id && row.in_use)
    });
    Ok(Json(Catalog {
        storage,
        project_moves,
        projects: Defaults {
            revision,
            default_id,
        },
    }))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Edit {
    Default(DefaultEdit),
    Storage(Update),
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum DefaultEdit {
    MakeDefault { id: Uuid, revision: Uuid },
}

async fn change(
    State(state): State<Library>,
    Extension(admission): Extension<StorageSettingsAdmin>,
    body: Result<Json<Edit>, JsonRejection>,
) -> Result<StatusCode, Failure> {
    let Json(edit) = body.map_err(|error| Failure(error.status(), settings::Error::Invalid))?;
    tokio::time::timeout(PROBE_TIMEOUT, async {
        match edit {
            Edit::Default(DefaultEdit::MakeDefault { id, revision }) => {
                managed::save(&state, admission, LibraryEdit::MakeDefault { id, revision }).await?
            }
            Edit::Storage(Update::Remove { id, revision }) => {
                managed::save(&state, admission, LibraryEdit::Remove { id, revision }).await?
            }
            Edit::Storage(update) => apply(&state, admission, update).await?,
        }
        Ok::<_, Failure>(())
    })
    .await
    .map_err(ApiError::storage_cause("save Storage settings"))??;
    Ok(StatusCode::NO_CONTENT)
}

async fn apply(
    state: &Library,
    admission: StorageSettingsAdmin,
    update: Update,
) -> Result<(), Failure> {
    let locations = locations(state)?;
    let (issuer, audience) = bind_caller_audience();
    let caller = issuer.issue(admission);
    let identity = managed::ProxyIdentity(audience);
    let name = match &update {
        Update::AddFilesystem { name, .. } | Update::AddS3 { name, .. } => Some((name, None)),
        Update::Rename { id, name, .. } => Some((name, Some(*id))),
        Update::Remove { .. } => return Err(conflict().into()),
        Update::Quota { .. }
        | Update::Suggest { .. }
        | Update::Warning { .. }
        | Update::Rotate { .. }
        | Update::RemovePolicy { .. }
        | Update::SavePolicy(_) => None,
    };
    // Do not hold the Projects writer through unrelated policy or capacity probes.
    let Some((name, id)) = name else {
        return settings::apply(locations, &identity, &caller, update)
            .await
            .map_err(Failure::from);
    };
    let mut tx = state.pool.begin().await?;
    let mut snapshot = store::lock(&mut tx).await?;
    managed::reconcile(state, locations, &mut tx, &mut snapshot).await?;
    store::check_projected_name(&mut tx, name, id).await?;
    settings::apply(locations, &identity, &caller, update).await?;
    managed::reconcile(state, locations, &mut tx, &mut snapshot).await?;
    tx.commit().await?;
    Ok(())
}

// This endpoint shares the Host Storage protocol, not the Library's message envelope.
struct Failure(StatusCode, settings::Error);

impl From<settings::Error> for Failure {
    fn from(error: settings::Error) -> Self {
        Self(
            StatusCode::from_u16(error.status()).expect("Storage uses standard HTTP statuses"),
            error,
        )
    }
}

impl From<ApiError> for Failure {
    fn from(ApiError(status, _): ApiError) -> Self {
        let reason = match status {
            StatusCode::FORBIDDEN => settings::Error::Forbidden,
            StatusCode::CONFLICT => settings::Error::Conflict,
            StatusCode::UNPROCESSABLE_ENTITY => settings::Error::Invalid,
            _ => settings::Error::Unavailable,
        };
        Self(status, reason)
    }
}

impl From<sqlx::Error> for Failure {
    fn from(error: sqlx::Error) -> Self {
        ApiError::from(error).into()
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({"code": self.1.code()}))).into_response()
    }
}
