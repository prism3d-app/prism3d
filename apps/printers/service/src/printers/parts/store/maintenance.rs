use axum::http::StatusCode;
use sea_query::{Expr, ExprTrait, LockType};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::database::{Transaction, expressions::lock, query_tx};
use crate::error::{ApiError, ApiResult, internal};

use super::super::input::{Adjustment, Change};
use super::{Item, apply_adjustment, items, locked_stock};

/// What the person recorded and whether it changed stock, independent of later edits to the item.
#[derive(Deserialize, Serialize)]
pub(in crate::printers) struct PartUse {
    pub(in crate::printers) part_id: Uuid,
    name: String,
    unit: Option<String>,
    deducted: bool,
}

pub(in crate::printers) async fn record_use(
    tx: &mut Transaction<'_>,
    part_id: Uuid,
    author: Uuid,
) -> ApiResult<PartUse> {
    let mut select = items().and_where(Expr::col("id").eq(part_id)).take();
    lock(&mut select, tx.engine(), LockType::Update);
    let item: Item = query_tx!(tx, select, query_as_with, fetch_optional)
        .map_err(internal("read part for maintenance"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    let deducted = item.on_hand > 0;
    if deducted {
        let adjustment =
            Adjustment::maintenance(item.revision, Change::Use, "Used in maintenance")?;
        apply_adjustment(tx, part_id, author, item.on_hand, adjustment).await?;
    }
    Ok(PartUse {
        part_id,
        name: item.details.name,
        unit: item.details.unit,
        deducted,
    })
}

pub(in crate::printers) async fn restore_use(
    tx: &mut Transaction<'_>,
    part: PartUse,
    author: Uuid,
) -> ApiResult<()> {
    if part.deducted {
        let (revision, count) = locked_stock(tx, part.part_id).await?;
        let adjustment =
            Adjustment::maintenance(revision, Change::Return, "Maintenance entry removed")?;
        apply_adjustment(tx, part.part_id, author, count, adjustment).await?;
    }
    Ok(())
}
