use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use prism3d_contracts::host::identity_v1::ProfileId;
use sea_query::{Expr, ExprTrait, LockType, Order, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};
use crate::error::{ApiError, ApiResult, internal};

use super::input::{Details, Movement, NewPart, Place};
use super::{PartId, PrinterId};

const PARTS: &str = "printer_individual_parts";
const MOVES: &str = "printer_individual_part_moves";
const CHANGED: ApiError = ApiError::CodedConflict {
    code: "part_changed",
    reason: "Reload the part before moving it.",
};
const RETIRED: ApiError = ApiError::CodedConflict {
    code: "part_retired",
    reason: "A retired part cannot be moved.",
};

#[derive(Serialize)]
pub(super) struct Part {
    id: PartId,
    revision: i32,
    details: Details,
    place: Place,
}

#[derive(sqlx::FromRow)]
struct PartRow {
    id: Uuid,
    revision: i32,
    #[sqlx(json)]
    details: Details,
    #[sqlx(flatten)]
    place: PlaceColumns,
}

// Only the current place needs relational columns: the printer must exist,
// and the database arbitrates occupancy even when there was nothing to lock.
#[derive(sqlx::FromRow)]
struct PlaceColumns {
    place_kind: String,
    place_name: Option<String>,
    printer_id: Option<Uuid>,
}

impl PlaceColumns {
    fn values(place: &Place) -> (&'static str, Option<&str>, Option<Uuid>) {
        match place {
            Place::Holding => ("holding", None, None),
            Place::Shelf { name } => ("shelf", Some(name), None),
            Place::Printer {
                printer_id,
                position,
            } => ("printer", Some(position), Some(printer_id.0)),
            Place::Retired => ("retired", None, None),
        }
    }

    fn read(self) -> ApiResult<Place> {
        match (self.place_kind.as_str(), self.place_name, self.printer_id) {
            ("holding", None, None) => Ok(Place::Holding),
            ("shelf", Some(name), None) => Ok(Place::Shelf { name }),
            ("printer", Some(position), Some(id)) => Ok(Place::Printer {
                printer_id: PrinterId(id),
                position,
            }),
            ("retired", None, None) => Ok(Place::Retired),
            _ => Err(internal("read individual part location")(InvalidPlace)),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("stored part has an inconsistent place")]
struct InvalidPlace;

impl PartRow {
    fn read(self) -> ApiResult<Part> {
        Ok(Part {
            id: PartId(self.id),
            revision: self.revision,
            details: self.details,
            place: self.place.read()?,
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum Actor {
    Person { profile_id: Uuid },
    Printer { printer_id: PrinterId },
}

impl Actor {
    pub(super) fn person(profile: ProfileId) -> Self {
        Self::Person {
            profile_id: profile.into(),
        }
    }
}

#[derive(Serialize, sqlx::FromRow)]
struct HistoryEntry {
    part_revision: i32,
    #[sqlx(json(nullable))]
    previous_place: Option<Place>,
    #[sqlx(json)]
    destination: Place,
    #[sqlx(json)]
    actor: Actor,
    logged_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub(super) struct Detail {
    part: Part,
    history: Vec<HistoryEntry>,
}

fn parts() -> sea_query::SelectStatement {
    Query::select()
        .columns([
            "id",
            "revision",
            "details",
            "place_kind",
            "place_name",
            "printer_id",
        ])
        .from(PARTS)
        .take()
}

pub(super) async fn list(pool: &Pool) -> ApiResult<Vec<Part>> {
    let select = parts();
    let rows: Vec<PartRow> = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("list individual printer parts"))?;
    let mut parts = rows
        .into_iter()
        .map(PartRow::read)
        .collect::<ApiResult<Vec<_>>>()?;
    parts.sort_by_cached_key(|part| (part.details.name.to_lowercase(), part.id.0));
    Ok(parts)
}

pub(super) async fn detail(pool: &Pool, id: PartId) -> ApiResult<Detail> {
    let select = parts().and_where(Expr::col("id").eq(id.0)).take();
    let row: Option<PartRow> = query_pool!(pool, select, query_as_with, fetch_optional)
        .map_err(internal("read individual printer part"))?;
    let part = found(row)?;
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
        // Keep history aligned with the revision read above, even if a newer move commits.
        .and_where(Expr::col("part_revision").lte(part.revision))
        .order_by("part_revision", Order::Desc)
        .take();
    let history = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("read individual printer part history"))?;
    Ok(Detail { part, history })
}

pub(super) async fn has_fitted(tx: &mut Transaction<'_>, printer: PrinterId) -> sqlx::Result<bool> {
    let select = Query::select()
        .expr(1)
        .from(PARTS)
        .and_where(Expr::col("printer_id").eq(printer.0))
        .limit(1)
        .take();
    let found: Option<i32> = query_tx!(tx, select, query_scalar_with, fetch_optional)?;
    Ok(found.is_some())
}

pub(super) async fn move_source(
    pool: &Pool,
    id: PartId,
    expected_revision: i32,
) -> ApiResult<Option<PrinterId>> {
    let select = Query::select()
        .columns(["revision", "printer_id"])
        .from(PARTS)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    let row: Option<(i32, Option<Uuid>)> = query_pool!(pool, select, query_as_with, fetch_optional)
        .map_err(internal("read individual part move source"))?;
    let (revision, printer) = row.ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    check_revision(revision, expected_revision)?;
    Ok(printer.map(PrinterId))
}

pub(super) async fn add(tx: &mut Transaction<'_>, new: NewPart, actor: Actor) -> ApiResult<PartId> {
    ensure_destination(tx, &new.place).await?;
    let id = PartId(Uuid::new_v4());
    let (kind, name, printer) = PlaceColumns::values(&new.place);
    let details = encode(new.details)?;
    let insert = Query::insert()
        .into_table(PARTS)
        .columns([
            "id",
            "revision",
            "details",
            "place_kind",
            "place_name",
            "printer_id",
        ])
        .values_panic([
            id.0.into(),
            1.into(),
            details.into(),
            kind.into(),
            name.into(),
            printer.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map_err(place_write)?;
    append(tx, id, 1, None, new.place, actor).await?;
    Ok(id)
}

pub(super) async fn move_part(
    tx: &mut Transaction<'_>,
    id: PartId,
    movement: Movement,
    actor: Actor,
) -> ApiResult<()> {
    let mut select = parts().and_where(Expr::col("id").eq(id.0)).take();
    lock(&mut select, tx.engine(), LockType::Update);
    let row = query_tx!(tx, select, query_as_with, fetch_optional)
        .map_err(internal("lock individual printer part"))?;
    let part = found(row)?;
    check_revision(part.revision, movement.revision)?;
    if part.place == Place::Retired {
        return Err(RETIRED);
    }
    let destination = movement.destination;
    if part.place == destination {
        return Ok(());
    }
    ensure_destination(tx, &destination).await?;
    let revision = movement.revision + 1;
    let (kind, name, printer) = PlaceColumns::values(&destination);
    let update = Query::update()
        .table(PARTS)
        .value("revision", revision)
        .value("place_kind", kind)
        .value("place_name", name)
        .value("printer_id", printer)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    query_tx!(tx, update, query_with, execute).map_err(place_write)?;
    append(tx, id, revision, Some(part.place), destination, actor).await
}

fn found(row: Option<PartRow>) -> ApiResult<Part> {
    row.ok_or(ApiError::Status(StatusCode::NOT_FOUND))?.read()
}

fn check_revision(current: i32, expected: i32) -> ApiResult<()> {
    if current != expected {
        return Err(CHANGED);
    }
    Ok(())
}

async fn ensure_destination(tx: &mut Transaction<'_>, place: &Place) -> ApiResult<()> {
    if let Place::Printer { printer_id, .. } = place
        && !super::super::super::store::lock_part_destination(tx, printer_id.0)
            .await
            .map_err(internal("check individual part destination"))?
    {
        return Err(ApiError::CodedRefusal {
            code: "part_printer_missing",
            reason: "Choose a saved printer.",
        });
    }
    Ok(())
}

fn place_write(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
    {
        return ApiError::CodedConflict {
            code: "part_position_occupied",
            reason: "Move the part already fitted at this position first.",
        };
    }
    internal("save individual printer part location")(error)
}

fn encode<T: Serialize>(value: T) -> ApiResult<serde_json::Value> {
    crate::postgres::json(value).map_err(internal("encode individual printer part"))
}

async fn append(
    tx: &mut Transaction<'_>,
    id: PartId,
    revision: i32,
    previous: Option<Place>,
    destination: Place,
    actor: Actor,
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
