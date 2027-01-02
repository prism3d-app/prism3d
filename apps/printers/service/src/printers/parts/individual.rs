//! Physical parts have an identity and a place, not a stock count.
mod factory;
mod fitted;
mod input;
mod store;
pub(in crate::printers) mod wear;

use axum::extract::{Extension, Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::database::Transaction;
use crate::error::{ApiResult, unread_body};
use crate::permissions::{Access, Action};

use self::input::{CatalogUpdate, Movement, NewPart};
use self::store::{Actor, Detail, ListedPart};
use super::{PrivateJson, commit, private_read, write_actions};

pub(in crate::printers) use factory::seed_factory;

const LIST: &str = "/api/printers/parts";
const FITTED: &str = "/api/printers/parts/fitted";
const ITEM: &str = "/api/printers/parts/{id}";
const MOVES: &str = "/api/printers/parts/{id}/moves";
const CATALOG: &str = "/api/printers/parts/{id}/catalog";
const WEAR: &str = "/api/printers/parts/{id}/wear";
const PARTS: &str = "printer_individual_parts";

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
struct PartId(Uuid);

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
struct PrinterId(Uuid);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(LIST, get(list).post(add))
        .route(FITTED, get(fitted::list))
        .route(ITEM, get(detail))
        .route(MOVES, post(move_part))
        .route(CATALOG, put(set_catalog))
        .route(WEAR, post(change_wear))
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    matches!(
        (method, route),
        (&Method::GET | &Method::HEAD | &Method::POST, LIST)
            | (&Method::GET | &Method::HEAD, ITEM | FITTED)
            | (&Method::POST, MOVES)
            | (&Method::POST, WEAR)
            | (&Method::PUT, CATALOG)
    )
}

pub(in crate::printers) async fn has_fitted(
    tx: &mut Transaction<'_>,
    printer: Uuid,
) -> sqlx::Result<bool> {
    store::has_fitted(tx, PrinterId(printer)).await
}

async fn list(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Vec<ListedPart>>> {
    private_read(&state, &headers, &actor, store::list(&state.pool).await).await
}

async fn detail(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Detail>> {
    private_read(
        &state,
        &headers,
        &actor,
        store::detail(&state.pool, id).await,
    )
    .await
}

#[derive(Serialize)]
struct CreatedParts {
    ids: Vec<PartId>,
}

async fn add(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<NewPart>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<CreatedParts>)> {
    let today = Utc::now().date_naive();
    let new = body.map_err(unread_body)?.0.validate(today)?;
    let session = state.current_session(&headers).await?;
    let destination = new.place.printer();
    let actions = actions(None, destination);
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions).await?;
    let ids = store::add(&mut tx, new, &Actor::person(access.profile())).await?;
    commit(tx).await?;
    if destination.is_some() {
        state.changes.invalidate_fitted_parts();
    }
    Ok((StatusCode::CREATED, Json(CreatedParts { ids })))
}

async fn move_part(
    State(state): State<AppState>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
    body: Result<Json<Movement>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let movement = body.map_err(unread_body)?.0.validate()?;
    let session = state.current_session(&headers).await?;
    // Recheck the source revision under lock. A replaced part can only leave
    // the authorized destination printer, and its return never fits it elsewhere.
    let source = store::write_source(&state.pool, id, movement.revision).await?;
    let destination = movement.destination.printer();
    let actions = actions(source, destination);
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions).await?;
    store::move_part(
        &mut tx,
        id,
        source,
        movement,
        Actor::person(access.profile()),
    )
    .await?;
    let status = commit(tx).await?;
    if source.is_some() || destination.is_some() {
        state.changes.invalidate_fitted_parts();
    }
    Ok(status)
}

async fn set_catalog(
    State(state): State<AppState>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
    body: Result<Json<CatalogUpdate>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let update = body.map_err(unread_body)?.0.validate()?;
    let session = state.current_session(&headers).await?;
    let source = store::write_source(&state.pool, id, update.revision).await?;
    let actions = actions(source, None);
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions).await?;
    store::set_catalog(&mut tx, id, source, update, Actor::person(access.profile())).await?;
    commit(tx).await
}

async fn change_wear(
    State(state): State<AppState>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
    body: Result<Json<store::WearUpdate>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let update = body.map_err(unread_body)?.0.validate()?;
    let session = state.current_session(&headers).await?;
    let source = store::write_source(&state.pool, id, update.revision()).await?;
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions(source, None)).await?;
    store::change_wear(&mut tx, id, source, update, Actor::person(access.profile())).await?;
    commit(tx).await
}

fn actions(source: Option<PrinterId>, destination: Option<PrinterId>) -> Vec<Action> {
    let mut actions = vec![Action::MaintainInventory];
    if let Some(printer) = source {
        actions.push(Action::Assign {
            machine: printer.0.into(),
        });
    }
    if let Some(printer_id) = destination
        && Some(printer_id) != source
    {
        actions.push(Action::Assign {
            machine: printer_id.0.into(),
        });
    }
    actions
}
