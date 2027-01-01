use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Order, Query, SelectStatement};
use serde::Serialize;

use crate::database::{Pool, Transaction, query_pool, query_tx};
use crate::error::{ApiResult, internal};

use super::{Actor, PartId, Place, encode};

const MOVES: &str = "printer_individual_part_moves";

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Entry {
    part_revision: i32,
    #[sqlx(json(nullable))]
    previous_place: Option<Place>,
    #[sqlx(json)]
    destination: Place,
    #[sqlx(json)]
    actor: Actor,
    logged_at: DateTime<Utc>,
}

pub(super) async fn read(pool: &Pool, id: PartId, revision: i32) -> ApiResult<Vec<Entry>> {
    let select = Query::select()
        .columns([
            "part_revision",
            "previous_place",
            "destination",
            "actor",
            "logged_at",
        ])
        .from(MOVES)
        .and_where(Expr::col("part_id").eq(id.0))
        // Keep history aligned with the part already read if a newer move commits.
        .and_where(Expr::col("part_revision").lte(revision))
        .order_by("part_revision", Order::Desc)
        .take();
    query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("read individual printer part history"))
}

pub(super) fn return_shelf() -> SelectStatement {
    Query::select()
        .expr(Expr::cust("destination ->> 'name'"))
        .from(MOVES)
        .and_where(Expr::cust("(destination ->> 'kind')").eq("shelf"))
        .order_by("part_revision", Order::Desc)
        .limit(1)
        .take()
}

pub(super) async fn return_place(tx: &mut Transaction<'_>, id: PartId) -> ApiResult<Place> {
    let select = return_shelf()
        .and_where(Expr::col("part_id").eq(id.0))
        .take();
    let shelf = query_tx!(tx, select, query_scalar_with, fetch_optional)
        .map_err(internal("read individual part return shelf"))?;
    Ok(shelf.map_or(Place::Holding, |name| Place::Shelf { name }))
}

pub(super) async fn append(
    tx: &mut Transaction<'_>,
    id: PartId,
    revision: i32,
    previous: Option<Place>,
    destination: Place,
    actor: &Actor,
) -> ApiResult<()> {
    let insert = Query::insert()
        .into_table(MOVES)
        .columns([
            "part_id",
            "part_revision",
            "previous_place",
            "destination",
            "actor",
            "logged_at",
        ])
        .values_panic([
            id.0.into(),
            revision.into(),
            previous.map(encode).transpose()?.into(),
            encode(destination)?.into(),
            encode(actor)?.into(),
            tx.now(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute)
        .map_err(internal("record individual printer part move"))?;
    Ok(())
}
