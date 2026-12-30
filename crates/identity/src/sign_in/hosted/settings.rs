//! The current local profile's Identity links. An Admin is not entitled to
//! inspect or change another member's connected identity.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use prism3d_host_db::query_pool;
use sea_query::{Expr, ExprTrait, Order, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::error::{disconnect_error, link_error};
use super::pending::{Flow, Operation, Surface};
use super::{
    ApiResult, Attempt, cancel_on, new_browser, poll_on, register, require_action, tab_proof,
};
use crate::error::{ApiError, internal};
use crate::hosted_approval::linking::{self, Assertion, LinkApproval, LinkError};
use crate::hosted_approval::{HostedProvider, disconnect};
use crate::sign_in::session;

pub(super) fn routes() -> Router<Flow> {
    Router::new()
        .route("/api/session/hosted-links", get(list))
        .route("/api/session/hosted-links/options", post(options))
        .route("/api/session/hosted-links/start", post(start))
        .route("/api/session/hosted-links/poll", post(poll))
        .route("/api/session/hosted-links/cancel", post(cancel))
        .route("/api/session/hosted-links/{link}", delete(remove))
}

#[derive(Serialize)]
struct LinkList {
    links: Vec<LinkSummary>,
    fresh_local_proof: bool,
}

#[derive(Serialize, sqlx::FromRow)]
struct LinkSummary {
    id: Uuid,
    provider: Option<String>,
}

async fn list(State(flow): State<Flow>, headers: HeaderMap) -> ApiResult<Json<LinkList>> {
    let caller = session::checked_session(&flow.host, &headers)
        .await
        .map_err(internal("list personal hosted links"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    if !crate::matches_profile(&headers, caller.profile_id) {
        return Err(super::DENIED);
    }
    let select = Query::select()
        .columns(["id", "provider"])
        .from("hosted_identity_links")
        .and_where(Expr::col("profile_id").eq(caller.profile_id))
        .order_by("id", Order::Asc)
        .take();
    let links = query_pool!(&flow.host.pool, select, query_as_with, fetch_all)
        .map_err(internal("list personal hosted links"))?;
    Ok(Json(LinkList {
        links,
        fresh_local_proof: caller.recent() && matches!(caller.way, crate::cookie::Way::Passkey(_)),
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkOptions {
    provider: HostedProvider,
    tab_proof: String,
}

async fn options(
    State(flow): State<Flow>,
    headers: HeaderMap,
    body: Result<Json<LinkOptions>, JsonRejection>,
) -> ApiResult<Json<serde_json::Value>> {
    require_action(&flow.host, &headers)?;
    let Json(body) = body.map_err(|error| ApiError::Status(error.status()))?;
    let tab = tab_proof(&body.tab_proof)?;
    linking::options(&flow.host, &headers, body.provider, &tab)
        .await
        .map(Json)
        .map_err(link_error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkStart {
    provider: HostedProvider,
    tab_proof: String,
    // Only omission selects the existing fresh-session path.
    #[serde(default, deserialize_with = "assertion")]
    proof: Option<Assertion>,
}

fn assertion<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Assertion>, D::Error> {
    Assertion::deserialize(value).map(Some)
}

async fn start(
    State(flow): State<Flow>,
    headers: HeaderMap,
    body: Result<Json<LinkStart>, JsonRejection>,
) -> ApiResult<Response> {
    require_action(&flow.host, &headers)?;
    let Json(body) = match body {
        Ok(body) => body,
        Err(JsonRejection::JsonDataError(_)) => return Err(link_error(LinkError::LocalProof)),
        Err(error) => return Err(ApiError::Status(error.status())),
    };
    let tab = tab_proof(&body.tab_proof)?;
    let (browser, encoded) = new_browser()?;
    let permit = flow.reserve().await?;
    let op = match body.proof {
        Some(proof) => {
            proof
                .start(&flow.host, &headers, body.provider, &browser, &tab)
                .await
        }
        None => LinkApproval::start(&flow.host, &headers, &browser, &tab).await,
    }
    .map_err(link_error)?;
    register(
        &flow,
        Operation::Link(Box::new(op)),
        body.provider,
        String::new(),
        permit,
        &encoded,
    )
    .await
}

async fn poll(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<Attempt>,
) -> ApiResult<Response> {
    poll_on(&flow, &headers, body, Surface::Settings).await
}

async fn cancel(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Json(body): Json<Attempt>,
) -> ApiResult<Response> {
    cancel_on(&flow, &headers, body, Surface::Settings).await
}

#[derive(Serialize)]
struct Removed {
    ended_browsers: u64,
}

async fn remove(
    State(flow): State<Flow>,
    headers: HeaderMap,
    Path(link): Path<Uuid>,
) -> ApiResult<Json<Removed>> {
    require_action(&flow.host, &headers)?;
    let result = disconnect::disconnect(&flow.host, &headers, link)
        .await
        .map_err(disconnect_error)?;
    Ok(Json(Removed {
        ended_browsers: result.ended_browsers,
    }))
}
