mod queries;

use std::collections::BTreeMap;

use axum::http::StatusCode;
use chrono::NaiveDate;
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Pool, Read, Transaction};
use crate::error::{ApiError, ApiResult, internal};

use super::super::invoice::review::ReviewLine;
use super::super::invoice::selection::{BAD_RECEIPT, Receipt, SelectedLine, StockItem};
use super::super::invoice::{Confirmation, OrderId, OrderIdentity, Repeat};

#[derive(sqlx::FromRow)]
pub(in crate::printers::parts) struct Latest {
    #[sqlx(flatten)]
    pub(in crate::printers::parts) repeat: Repeat,
    import_number: i64,
}

pub(in crate::printers::parts) enum Confirmed {
    Added,
    Replayed,
    Repeat(Repeat),
}

pub(in crate::printers::parts) async fn latest(
    db: Read<'_, '_>,
    identity: &OrderIdentity,
) -> ApiResult<Option<Latest>> {
    queries::latest(db, identity)
        .await
        .map_err(internal("look up previous part order"))
}

pub(in crate::printers::parts) async fn confirm(
    tx: &mut Transaction<'_>,
    author: Uuid,
    input: Confirmation,
) -> ApiResult<Confirmed> {
    let id = input.selection.id;
    queries::lock_confirmation(tx, id, &input.identity)
        .await
        .map_err(internal("lock printer parts confirmation"))?;
    if let Some(prior) = queries::digest(tx, id)
        .await
        .map_err(internal("read printer parts confirmation"))?
    {
        return replay(&prior, &input.request_digest);
    }
    let selected = input.selection.checked(&input.purchase)?;
    let import_number = match latest((&mut *tx).into(), &input.identity).await? {
        Some(prior) if input.selection.repeat != Some(prior.repeat.id) => {
            return Ok(Confirmed::Repeat(prior.repeat));
        }
        Some(prior) => prior.import_number.checked_add(1).ok_or_else(|| {
            ApiError::internal("number part order import", "import limit reached")
        })?,
        None if input.selection.repeat.is_some() => {
            return Err(ApiError::CodedConflict {
                code: "invoice_repeat_changed",
                reason: "The acknowledged import does not match this invoice.",
            });
        }
        None => 1,
    };
    save_confirmation(tx, author, &input, import_number, selected).await?;
    Ok(Confirmed::Added)
}

fn replay(prior: &[u8], requested: &[u8]) -> ApiResult<Confirmed> {
    if prior != requested {
        return Err(ApiError::CodedConflict {
            code: "invoice_id_reused",
            reason: "This import ID was already used with a different invoice or selection.",
        });
    }
    Ok(Confirmed::Replayed)
}

async fn save_confirmation(
    tx: &mut Transaction<'_>,
    author: Uuid,
    input: &Confirmation,
    import_number: i64,
    selected: Vec<SelectedLine<'_>>,
) -> ApiResult<()> {
    queries::insert_order(tx, author, input, import_number)
        .await
        .map_err(internal("save printer parts order"))?;
    let id = input.selection.id;
    let mut lines = Vec::new();
    let mut stock = StockChanges::default();
    for line in selected {
        let item = match line.item {
            StockItem::Existing(id) => id,
            StockItem::New(fields) => super::add(tx, author, fields).await?,
        };
        stock.add(item, line.arrived)?;
        lines.push(OrderLine {
            item,
            index: line.index,
            ordered: line.ordered,
            arrived: line.arrived,
            evidence: line.evidence,
        });
    }
    // Lock existing stock in the same order as the receiving endpoint, before line FKs.
    stock.apply(tx, author).await?;
    queries::insert_lines(tx, id, lines)
        .await
        .map_err(internal("save printer parts order lines"))
}

struct OrderLine<'a> {
    item: Uuid,
    index: i32,
    ordered: i32,
    arrived: i32,
    evidence: &'a ReviewLine,
}

#[derive(Serialize)]
pub(in crate::printers::parts) struct OpenOrder {
    #[serde(flatten)]
    order: OrderHeader,
    lines: Vec<OpenLine>,
}

#[derive(Serialize, sqlx::FromRow)]
struct OrderHeader {
    id: OrderId,
    revision: i32,
    seller: String,
    order_number: Option<String>,
    bought_on: Option<NaiveDate>,
}

#[derive(Serialize)]
struct OpenLine {
    index: i32,
    item_id: Uuid,
    name: String,
    ordered: i32,
    received: i32,
}

pub(in crate::printers::parts) async fn open(pool: &Pool) -> ApiResult<Vec<OpenOrder>> {
    let rows = queries::open(pool)
        .await
        .map_err(internal("list outstanding printer parts orders"))?;
    let mut orders: Vec<OpenOrder> = Vec::new();
    for row in rows {
        let line = OpenLine {
            index: row.line.index,
            item_id: row.line.item_id,
            name: row.details.name,
            ordered: row.line.ordered,
            received: row.line.received,
        };
        if let Some(last) = orders.last_mut()
            && last.order.id == row.order.id
        {
            last.lines.push(line);
        } else {
            orders.push(OpenOrder {
                order: row.order,
                lines: vec![line],
            });
        }
    }
    Ok(orders)
}

const ORDER_CHANGED: ApiError = ApiError::CodedConflict {
    code: "order_changed",
    reason: "Reload this order before receiving more units.",
};

pub(in crate::printers::parts) async fn receive(
    tx: &mut Transaction<'_>,
    id: OrderId,
    author: Uuid,
    receipt: Receipt,
) -> ApiResult<()> {
    let revision = queries::lock_order(tx, id)
        .await
        .map_err(internal("lock printer parts order"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    if revision != receipt.revision {
        return Err(ORDER_CHANGED);
    }
    let next_revision = revision.checked_add(1).ok_or(ORDER_CHANGED)?;
    let lines = queries::read_lines(tx, id, &receipt.lines)
        .await
        .map_err(internal("read printer parts order lines"))?;
    let mut stock = StockChanges::default();
    for requested in receipt.lines {
        let line = lines.get(&requested.index).ok_or(BAD_RECEIPT)?;
        if requested.quantity > line.ordered - line.received {
            return Err(BAD_RECEIPT);
        }
        stock.add(line.item_id, requested.quantity)?;
        queries::write_received(tx, id, line, line.received + requested.quantity)
            .await
            .map_err(internal("save received printer parts"))?;
    }
    stock.apply(tx, author).await?;
    queries::write_revision(tx, id, next_revision)
        .await
        .map_err(internal("advance printer parts order revision"))
}

#[derive(Default)]
struct StockChanges(BTreeMap<Uuid, i32>);

impl StockChanges {
    fn add(&mut self, item: Uuid, quantity: i32) -> ApiResult<()> {
        let total = self.0.entry(item).or_default();
        *total = total.checked_add(quantity).ok_or(ApiError::CodedRefusal {
            code: "part_input",
            reason: "This purchase would put stock outside the allowed count.",
        })?;
        Ok(())
    }

    async fn apply(self, tx: &mut Transaction<'_>, author: Uuid) -> ApiResult<()> {
        for (item, quantity) in self.0 {
            super::receive(tx, item, author, quantity).await?;
        }
        Ok(())
    }
}
