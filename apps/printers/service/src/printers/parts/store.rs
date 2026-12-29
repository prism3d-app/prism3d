use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, LockType, Order, Query};
use serde::Serialize;
use uuid::Uuid;

use super::input::{Adjustment, Details, NewItem, Revision};
use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};
use crate::error::{ApiError, ApiResult, internal};

const PARTS: &str = "printer_parts";
const MOVEMENTS: &str = "printer_part_movements";
const RECENT_MOVEMENTS: u64 = 30;

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Item {
    id: Uuid,
    revision: i32,
    on_hand: i32,
    #[serde(flatten)]
    #[sqlx(json)]
    details: Details,
}

#[derive(Serialize, sqlx::FromRow)]
struct Movement {
    id: Uuid,
    kind: String,
    previous_count: i32,
    on_hand: i32,
    author_id: Uuid,
    logged_at: DateTime<Utc>,
    note: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Detail {
    item: Item,
    history: Vec<Movement>,
}

fn items() -> sea_query::SelectStatement {
    Query::select()
        .columns(["id", "revision", "on_hand", "details"])
        .from(PARTS)
        .take()
}

pub(super) async fn list(pool: &Pool) -> sqlx::Result<Vec<Item>> {
    let select = items();
    let mut items: Vec<Item> = query_pool!(pool, select, query_as_with, fetch_all)?;
    items.sort_by_cached_key(|item| (item.details.name.to_lowercase(), item.id));
    Ok(items)
}

pub(super) async fn detail(pool: &Pool, id: Uuid) -> ApiResult<Detail> {
    let select = items().and_where(Expr::col("id").eq(id)).take();
    let item: Item = query_pool!(pool, select, query_as_with, fetch_optional)
        .map_err(internal("read printer part"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    let select = Query::select()
        .columns([
            "id",
            "kind",
            "previous_count",
            "on_hand",
            "author_id",
            "logged_at",
            "note",
        ])
        .from(MOVEMENTS)
        .and_where(Expr::col("part_id").eq(id))
        // A concurrent adjustment must not show up ahead of the displayed count.
        .and_where(Expr::col("part_revision").lte(item.revision))
        .order_by("part_revision", Order::Desc)
        .limit(RECENT_MOVEMENTS)
        .take();
    let history = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("read printer part stock history"))?;
    Ok(Detail { item, history })
}

pub(super) async fn add(
    tx: &mut Transaction<'_>,
    author: Uuid,
    fields: NewItem,
) -> ApiResult<Uuid> {
    let id = Uuid::new_v4();
    let details = encode(fields.details)?;
    let insert = Query::insert()
        .into_table(PARTS)
        .columns(["id", "revision", "on_hand", "details"])
        .values_panic([id.into(), 1.into(), fields.on_hand.into(), details.into()])
        .take();
    query_tx!(tx, insert, query_with, execute).map_err(internal("add printer part"))?;
    Record {
        id,
        revision: 1,
        kind: "opening",
        previous: 0,
        on_hand: fields.on_hand,
        author,
        note: None,
    }
    .append(tx)
    .await?;
    Ok(id)
}

pub(super) async fn edit(tx: &mut Transaction<'_>, id: Uuid, fields: Revision) -> ApiResult<()> {
    current(tx, id, fields.revision).await?;
    let details = encode(fields.details)?;
    let update = update(id, fields.revision).value("details", details).take();
    query_tx!(tx, update, query_with, execute).map_err(internal("edit printer part"))?;
    Ok(())
}

pub(super) async fn adjust(
    tx: &mut Transaction<'_>,
    id: Uuid,
    author: Uuid,
    fields: Adjustment,
) -> ApiResult<()> {
    let previous = current(tx, id, fields.revision).await?;
    let on_hand = fields.next_count(previous)?;
    let update = update(id, fields.revision).value("on_hand", on_hand).take();
    query_tx!(tx, update, query_with, execute).map_err(internal("change printer part count"))?;
    Record {
        id,
        revision: fields.revision + 1,
        kind: fields.kind.stored(),
        previous,
        on_hand,
        author,
        note: fields.note,
    }
    .append(tx)
    .await
}

fn encode(details: Details) -> ApiResult<serde_json::Value> {
    crate::postgres::json(details).map_err(internal("encode printer part details"))
}

async fn current(tx: &mut Transaction<'_>, id: Uuid, expected: i32) -> ApiResult<i32> {
    let mut select = Query::select()
        .columns(["revision", "on_hand"])
        .from(PARTS)
        .and_where(Expr::col("id").eq(id))
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    let (revision, count): (i32, i32) = query_tx!(tx, select, query_as_with, fetch_optional)
        .map_err(internal("lock printer part"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    if revision != expected {
        return Err(ApiError::Status(StatusCode::CONFLICT));
    }
    Ok(count)
}

fn update(id: Uuid, revision: i32) -> sea_query::UpdateStatement {
    Query::update()
        .table(PARTS)
        .value("revision", revision + 1)
        .and_where(Expr::col("id").eq(id))
        .take()
}

struct Record {
    id: Uuid,
    revision: i32,
    kind: &'static str,
    previous: i32,
    on_hand: i32,
    author: Uuid,
    note: Option<String>,
}

impl Record {
    async fn append(self, tx: &mut Transaction<'_>) -> ApiResult<()> {
        let insert = Query::insert()
            .into_table(MOVEMENTS)
            .columns([
                "id",
                "part_id",
                "part_revision",
                "kind",
                "previous_count",
                "on_hand",
                "author_id",
                "logged_at",
                "note",
            ])
            .values_panic([
                Uuid::new_v4().into(),
                self.id.into(),
                self.revision.into(),
                self.kind.into(),
                self.previous.into(),
                self.on_hand.into(),
                self.author.into(),
                tx.now(),
                self.note.into(),
            ])
            .take();
        query_tx!(tx, insert, query_with, execute)
            .map_err(internal("record printer part movement"))?;
        Ok(())
    }
}
