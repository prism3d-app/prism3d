use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Order, Query, SelectStatement};
use serde::Serialize;

use crate::database::{Transaction, query_tx};
use crate::error::{ApiResult, internal};

use super::super::input::CatalogChange;
use super::wear_update::WearChange;
use super::{Actor, PARTS, PartId, Place, encode};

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
    #[sqlx(json(nullable))]
    catalog_change: Option<CatalogChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[sqlx(json(nullable))]
    wear_change: Option<WearChange>,
}

pub(super) enum Event<'a> {
    Placed {
        previous: Option<&'a Place>,
        destination: &'a Place,
    },
    Catalog {
        place: &'a Place,
        change: CatalogChange,
    },
    Wear {
        place: &'a Place,
        change: WearChange,
    },
}

pub(super) async fn read(tx: &mut Transaction<'_>, id: PartId) -> ApiResult<Vec<Entry>> {
    let select = Query::select()
        .columns([
            "part_revision",
            "previous_place",
            "destination",
            "actor",
            "logged_at",
            "catalog_change",
            "wear_change",
        ])
        .from(MOVES)
        .and_where(Expr::col("part_id").eq(id.0))
        .order_by("part_revision", Order::Desc)
        .take();
    query_tx!(tx, select, query_as_with, fetch_all)
        .map_err(internal("read individual printer part history"))
}

fn placements() -> SelectStatement {
    Query::select()
        .from(MOVES)
        .and_where(Expr::col("catalog_change").is_null())
        .and_where(Expr::col("wear_change").is_null())
        .order_by("part_revision", Order::Desc)
        .limit(1)
        .take()
}

pub(super) fn return_shelf() -> SelectStatement {
    placements()
        .expr(Expr::cust("destination ->> 'name'"))
        .and_where(Expr::cust("(destination ->> 'kind')").eq("shelf"))
        .take()
}

/// Classify the current fitting by its last placement, not its last catalog or wear edit.
pub(super) fn fitted_actor() -> Expr {
    let actor = placements()
        .column("actor")
        .and_where(Expr::col("part_id").eq(Expr::col((PARTS, "id"))))
        .take();
    Expr::case(
        Expr::col((PARTS, "printer_id")).is_not_null(),
        Expr::SubQuery(None, Box::new(actor.into())),
    )
    .finally(Expr::cust("NULL"))
    .into()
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
    event: Event<'_>,
    actor: &Actor,
) -> ApiResult<()> {
    let (previous, destination, catalog, wear) = match event {
        Event::Placed {
            previous,
            destination,
        } => (previous, destination, None, None),
        Event::Catalog { place, change } => (Some(place), place, Some(change), None),
        Event::Wear { place, change } => (Some(place), place, None, Some(change)),
    };
    let insert = Query::insert()
        .into_table(MOVES)
        .columns([
            "part_id",
            "part_revision",
            "previous_place",
            "destination",
            "actor",
            "logged_at",
            "catalog_change",
            "wear_change",
        ])
        .values_panic([
            id.0.into(),
            revision.into(),
            previous.map(encode).transpose()?.into(),
            encode(destination)?.into(),
            encode(actor)?.into(),
            tx.now(),
            catalog.map(encode).transpose()?.into(),
            wear.map(encode).transpose()?.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute)
        .map_err(internal("record individual printer part history"))?;
    Ok(())
}
