//! Installation-wide purchasing references, independent of any inventory owner.

mod input;
mod store;

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::routing::{get, put};
use axum::{Json, Router};
use prism3d_identity::error::{ApiError, ApiResult, internal};
use prism3d_identity::sign_in::permissions::{admin_write, current};
use serde::{Deserialize, Serialize};
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::Uuid;

use crate::{Host, Product};
use input::{Fields, Input};

// Accommodate escaped URLs and names while keeping write requests small.
const INPUT_LIMIT: usize = 16 * 1024;
const CHANGED: ApiError = ApiError::CodedConflict {
    code: "store_changed",
    reason: "This store changed. Return to Stores and review the current list.",
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
struct StoreId(Uuid);

#[derive(Serialize, sqlx::FromRow)]
struct SavedStore {
    #[sqlx(try_from = "Uuid")]
    id: StoreId,
    name: String,
    homepage: Option<String>,
}

impl From<Uuid> for StoreId {
    fn from(id: Uuid) -> Self {
        Self(id)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    id: StoreId,
    fields: Input,
    separate_from: Option<StoreId>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Creation {
    Saved,
    Similar {
        store: SavedStore,
        same_homepage: bool,
    },
}

pub(super) fn routes(host: Host) -> Router {
    if matches!(host.product, Product::Workspace) {
        return Router::new();
    }
    Router::new()
        .route("/api/settings/stores", get(list).post(create))
        .route("/api/settings/stores/{id}", put(edit).delete(archive))
        .layer(DefaultBodyLimit::max(INPUT_LIMIT))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        ))
        .with_state(host)
}

async fn list(State(host): State<Host>, headers: HeaderMap) -> ApiResult<Json<Vec<SavedStore>>> {
    current(&host, &headers)
        .await
        .map_err(internal("check Stores access"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    Ok(Json(
        store::list(&host.pool)
            .await
            .map_err(internal("list saved stores"))?,
    ))
}

async fn create(
    State(host): State<Host>,
    headers: HeaderMap,
    Json(request): Json<Create>,
) -> ApiResult<Json<Creation>> {
    let mut tx = admin_write(&host, &headers).await?;
    let fields = Fields::try_from(request.fields)?;
    let result = store::create(&mut tx, request.id, &fields, request.separate_from)
        .await
        .map_err(internal("add saved store"))?;
    let outcome = match result {
        store::Add::Saved => Creation::Saved,
        store::Add::IdInUse => return Err(CHANGED),
        store::Add::Similar(store) => Creation::Similar {
            same_homepage: fields.matches_homepage(store.homepage.as_deref()),
            store,
        },
    };
    tx.commit().await.map_err(internal("commit saved store"))?;
    Ok(Json(outcome))
}

async fn edit(
    State(host): State<Host>,
    headers: HeaderMap,
    Path(id): Path<StoreId>,
    Json(input): Json<Input>,
) -> ApiResult<StatusCode> {
    let mut tx = admin_write(&host, &headers).await?;
    let fields = Fields::try_from(input)?;
    if !store::edit(&mut tx, id, &fields)
        .await
        .map_err(internal("edit saved store"))?
    {
        return Err(CHANGED);
    }
    tx.commit().await.map_err(internal("commit edited store"))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn archive(
    State(host): State<Host>,
    headers: HeaderMap,
    Path(id): Path<StoreId>,
) -> ApiResult<StatusCode> {
    let mut tx = admin_write(&host, &headers).await?;
    if !store::archive(&mut tx, id)
        .await
        .map_err(internal("archive saved store"))?
    {
        return Err(CHANGED);
    }
    tx.commit()
        .await
        .map_err(internal("commit archived store"))?;
    Ok(StatusCode::NO_CONTENT)
}
