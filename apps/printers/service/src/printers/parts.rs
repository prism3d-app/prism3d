//! Shared workshop stock. Nothing here depends on a connected printer or store.
mod individual;
mod input;
mod invoice;
mod store;
#[cfg(test)]
mod tests;

use axum::extract::{DefaultBodyLimit, Extension, Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use uuid::Uuid;

use crate::app::AppState;
use crate::database::Transaction;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::{Access, Action, GrantHold, SessionCaller};

use self::input::{Adjustment, NewItem, Revision};
pub(super) use individual::has_fitted;
pub(super) use individual::seed_factory;
pub(super) use individual::wear;
pub(super) use store::maintenance::{PartUse, record_use, restore_use};

const LIST: &str = "/api/printers/supplies";
const ITEM: &str = "/api/printers/supplies/{id}";
const STOCK: &str = "/api/printers/supplies/{id}/stock";

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(LIST, get(list).post(add))
        .route(ITEM, get(detail).put(edit))
        .route(STOCK, post(adjust))
        .merge(individual::routes())
        .layer(DefaultBodyLimit::max(16 * 1024))
        .merge(invoice::routes())
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    invoice::user_route(method, route)
        || individual::user_route(method, route)
        || matches!(
            (method, route),
            (&Method::GET | &Method::HEAD | &Method::POST, LIST)
                | (&Method::GET | &Method::HEAD | &Method::PUT, ITEM)
                | (&Method::POST, STOCK)
        )
}

type PrivateJson<T> = ([(header::HeaderName, &'static str); 1], Json<T>);

#[derive(Serialize)]
struct Model {
    id: &'static str,
    name: &'static str,
}

#[derive(Serialize)]
struct CategoryChoice {
    id: input::Category,
    name: &'static str,
}

#[derive(Serialize)]
struct Inventory {
    items: Vec<store::Item>,
    models: Vec<Model>,
    categories: [CategoryChoice; input::Category::CHOICES.len()],
}

async fn list(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Inventory>> {
    let items = store::list(&state.pool)
        .await
        .map_err(internal("list printer supplies"))?;
    let models = super::models::MODELS
        .iter()
        .filter(|model| input::exact_model(model.id))
        .map(|model| Model {
            id: model.id,
            name: model.name,
        })
        .collect();
    let categories = input::Category::CHOICES.map(|(id, name)| CategoryChoice { id, name });
    private_read(
        &state,
        &headers,
        &actor,
        Ok(Inventory {
            items,
            models,
            categories,
        }),
    )
    .await
}

async fn detail(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<store::Detail>> {
    private_read(
        &state,
        &headers,
        &actor,
        store::detail(&state.pool, id).await,
    )
    .await
}

fn private<T>(data: T) -> PrivateJson<T> {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(data))
}

async fn private_read<T>(
    state: &AppState,
    headers: &HeaderMap,
    actor: &Access,
    data: ApiResult<T>,
) -> ApiResult<PrivateJson<T>> {
    super::access::confirm(state, headers, actor).await?;
    data.map(private)
}

#[derive(Serialize)]
struct Created<Id> {
    id: Id,
}

async fn created<Id>(tx: Transaction<'_>, id: Id) -> ApiResult<(StatusCode, Json<Created<Id>>)> {
    commit(tx).await?;
    Ok((StatusCode::CREATED, Json(Created { id })))
}

async fn add(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<NewItem>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Created<Uuid>>)> {
    let fields = body.map_err(unread_body)?.0.validate()?;
    let (mut tx, actor, _grant) = write(&state, &headers).await?;
    let id = store::add(&mut tx, actor, fields).await?;
    created(tx, id).await
}

async fn edit(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Revision>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let fields = body.map_err(unread_body)?.0.validate()?;
    let (mut tx, _, _grant) = write(&state, &headers).await?;
    store::edit(&mut tx, id, fields).await?;
    commit(tx).await
}

async fn adjust(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Adjustment>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let fields = body.map_err(unread_body)?.0.validate()?;
    let (mut tx, actor, _grant) = write(&state, &headers).await?;
    store::adjust(&mut tx, id, actor, fields).await?;
    commit(tx).await
}

async fn write(
    state: &AppState,
    headers: &HeaderMap,
) -> ApiResult<(Transaction<'static>, Uuid, GrantHold)> {
    let session = state.current_session(headers).await?;
    let (tx, access, grant) = write_actions(state, &session, &[Action::MaintainInventory]).await?;
    Ok((tx, access.profile().into(), grant))
}

async fn write_actions(
    state: &AppState,
    session: &SessionCaller,
    actions: &[Action],
) -> ApiResult<(Transaction<'static>, Access, GrantHold)> {
    let (access, grant) = session
        .authority
        .hold(&session.caller, actions)
        .await
        .map_err(internal("authorize printer inventory change"))?
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))?;
    let tx = state
        .pool
        .begin_read_committed()
        .await
        .map_err(internal("begin printer inventory change"))?;
    Ok((tx, access, grant))
}

async fn commit(tx: Transaction<'_>) -> ApiResult<StatusCode> {
    tx.commit()
        .await
        .map_err(internal("commit printer inventory change"))?;
    Ok(StatusCode::NO_CONTENT)
}
