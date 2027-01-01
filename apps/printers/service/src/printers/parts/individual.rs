//! Physical parts have an identity and a place, not a stock count.
mod input;
mod store;

use axum::extract::{Extension, Path, State, rejection::JsonRejection};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::database::Transaction;
use crate::error::{ApiResult, unread_body};
use crate::permissions::{Access, Action};

use self::input::{Movement, NewPart, Place};
use self::store::{Actor, Detail, Part};
use super::{PrivateJson, commit, private, write_actions};

const LIST: &str = "/api/printers/parts/items";
const ITEM: &str = "/api/printers/parts/items/{id}";
const MOVES: &str = "/api/printers/parts/items/{id}/moves";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(transparent)]
struct PartId(Uuid);

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
struct PrinterId(Uuid);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(LIST, get(list).post(add))
        .route(ITEM, get(detail))
        .route(MOVES, post(move_part))
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    matches!(
        (method, route),
        (&Method::GET | &Method::HEAD | &Method::POST, LIST)
            | (&Method::GET | &Method::HEAD, ITEM)
            | (&Method::POST, MOVES)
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
) -> ApiResult<PrivateJson<Vec<Part>>> {
    let parts = store::list(&state.pool).await?;
    super::super::access::confirm(&state, &headers, &actor).await?;
    Ok(private(parts))
}

async fn detail(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Detail>> {
    let saved = store::detail(&state.pool, id).await?;
    super::super::access::confirm(&state, &headers, &actor).await?;
    Ok(private(saved))
}

#[derive(Serialize)]
struct Created {
    id: PartId,
}

async fn add(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<NewPart>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Created>)> {
    let new = body.map_err(unread_body)?.0.validate()?;
    let session = state.current_session(&headers).await?;
    let actions = actions(None, &new.place);
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions).await?;
    let id = store::add(&mut tx, new, Actor::person(access.profile())).await?;
    commit(tx).await?;
    Ok((StatusCode::CREATED, Json(Created { id })))
}

async fn move_part(
    State(state): State<AppState>,
    Path(id): Path<PartId>,
    headers: HeaderMap,
    body: Result<Json<Movement>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let movement = body.map_err(unread_body)?.0.validate()?;
    let session = state.current_session(&headers).await?;
    // Read the source before taking the Host fence, then recheck the same
    // revision under the part lock. Neither end of a move can escape its grant.
    let source = store::move_source(&state.pool, id, movement.revision).await?;
    let actions = actions(source, &movement.destination);
    let (mut tx, access, _grant) = write_actions(&state, &session, &actions).await?;
    store::move_part(&mut tx, id, movement, Actor::person(access.profile())).await?;
    commit(tx).await
}

fn actions(source: Option<PrinterId>, destination: &Place) -> Vec<Action> {
    let mut actions = vec![Action::MaintainInventory];
    if let Some(printer) = source {
        actions.push(Action::Assign {
            machine: printer.0.into(),
        });
    }
    if let Place::Printer { printer_id, .. } = destination
        && Some(*printer_id) != source
    {
        actions.push(Action::Assign {
            machine: printer_id.0.into(),
        });
    }
    actions
}
