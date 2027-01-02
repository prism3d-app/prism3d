use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use sea_query::{Expr, ExprTrait, Order, Query};
use serde::Serialize;
use uuid::Uuid;

use crate::app::AppState;
use crate::database::{Pool, query_pool};
use crate::error::{ApiResult, internal};
use crate::permissions::Access;

use super::super::{PrivateJson, private_read};
use super::PARTS;
use super::input::{Details, Kind};

#[derive(Serialize)]
pub(super) struct FittedPart {
    printer_id: Uuid,
    position: String,
    name: String,
    kind: Kind,
}

#[derive(sqlx::FromRow)]
struct FittedRow {
    printer_id: Uuid,
    place_name: String,
    #[sqlx(json)]
    details: Details,
}

pub(super) async fn list(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Vec<FittedPart>>> {
    private_read(&state, &headers, &actor, read(&state.pool).await).await
}

async fn read(pool: &Pool) -> ApiResult<Vec<FittedPart>> {
    // Fit is inventory state, not inferred from the most recent printer report.
    // Don't join wear or send purchase details to every printer card.
    let select = Query::select()
        .columns(["printer_id", "place_name", "details"])
        .from(PARTS)
        .and_where(Expr::col("printer_id").is_not_null())
        .order_by("printer_id", Order::Asc)
        .order_by("place_name", Order::Asc)
        .take();
    let rows: Vec<FittedRow> = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("list fitted printer parts"))?;
    Ok(rows
        .into_iter()
        .map(|row| FittedPart {
            printer_id: row.printer_id,
            position: row.place_name,
            name: row.details.name,
            kind: row.details.kind,
        })
        .collect())
}
