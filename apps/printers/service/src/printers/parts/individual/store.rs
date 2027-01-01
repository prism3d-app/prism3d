mod history;
mod intake;

use axum::http::StatusCode;
use prism3d_contracts::host::identity_v1::ProfileId;
use sea_query::{Expr, ExprTrait, LockType, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};
use crate::error::{ApiError, ApiResult, internal};

use self::history::Event;
pub(super) use self::intake::add;
use super::input::{CatalogUpdate, Details, Movement, Place, Replacement};
use super::{PartId, PrinterId};

const PARTS: &str = "printer_individual_parts";
const CHANGED: ApiError = ApiError::CodedConflict {
    code: "part_changed",
    reason: "Reload the part before changing it.",
};
const RETIRED: ApiError = ApiError::CodedConflict {
    code: "part_retired",
    reason: "A retired part cannot be moved.",
};
const OCCUPIED: ApiError = ApiError::CodedConflict {
    code: "part_position_occupied",
    reason: "Review the part fitted at this position before moving.",
};
const MISSING_PRINTER: ApiError = ApiError::CodedRefusal {
    code: "part_printer_missing",
    reason: "Choose a saved printer.",
};

#[derive(Serialize)]
struct Part {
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

#[derive(Serialize)]
pub(super) struct ListedPart {
    #[serde(flatten)]
    part: Part,
    return_shelf: Option<String>,
}

#[derive(sqlx::FromRow)]
struct ListedRow {
    #[sqlx(flatten)]
    part: PartRow,
    return_shelf: Option<String>,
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

#[derive(Serialize)]
pub(super) struct Detail {
    part: Part,
    history: Vec<history::Entry>,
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

pub(super) async fn list(pool: &Pool) -> ApiResult<Vec<ListedPart>> {
    // One snapshot for current revisions and their previews. History's
    // (part_id, part_revision) key supports the newest-first lookup.
    let shelf = history::return_shelf()
        .and_where(Expr::col("part_id").eq(Expr::col((PARTS, "id"))))
        .take();
    let select = parts().expr_as(shelf, "return_shelf").take();
    let rows: Vec<ListedRow> = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("list individual printer parts"))?;
    let mut parts = rows
        .into_iter()
        .map(|row| {
            Ok(ListedPart {
                part: row.part.read()?,
                return_shelf: row.return_shelf,
            })
        })
        .collect::<ApiResult<Vec<_>>>()?;
    parts.sort_by_cached_key(|row| (row.part.details.name.to_lowercase(), row.part.id.0));
    Ok(parts)
}

pub(super) async fn detail(pool: &Pool, id: PartId) -> ApiResult<Detail> {
    let select = parts().and_where(Expr::col("id").eq(id.0)).take();
    let row: Option<PartRow> = query_pool!(pool, select, query_as_with, fetch_optional)
        .map_err(internal("read individual printer part"))?;
    let part = found(row)?;
    let history = history::read(pool, id, part.revision).await?;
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

pub(super) async fn write_source(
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
        .map_err(internal("read individual part write source"))?;
    let (revision, printer) = row.ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    check_revision(revision, expected_revision)?;
    Ok(printer.map(PrinterId))
}

pub(super) async fn set_catalog(
    tx: &mut Transaction<'_>,
    id: PartId,
    source: Option<PrinterId>,
    update: CatalogUpdate,
    actor: Actor,
) -> ApiResult<()> {
    // Replacements check the occupant's revision under the printer lock.
    // Keep the same printer-before-part lock order even without a place change.
    lock_printers(tx, source, None).await?;
    let mut part = lock_part(tx, id, update.revision).await?;
    let Some(change) = part.details.change_catalog(update) else {
        return Ok(());
    };
    let revision = part.revision + 1;
    let save = Query::update()
        .table(PARTS)
        .value("revision", revision)
        .value("details", encode(part.details)?)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    query_tx!(tx, save, query_with, execute)
        .map_err(internal("save individual printer part catalog association"))?;
    let event = Event::Catalog {
        place: &part.place,
        change,
    };
    history::append(tx, id, revision, event, &actor).await
}

pub(super) async fn move_part(
    tx: &mut Transaction<'_>,
    id: PartId,
    source: Option<PrinterId>,
    movement: Movement,
    actor: Actor,
) -> ApiResult<()> {
    let destination = movement.destination;
    let destination_exists = lock_printers(tx, source, destination.printer()).await?;
    let part = lock_part(tx, id, movement.revision).await?;
    if part.place == Place::Retired {
        return Err(RETIRED);
    }
    if let Some(replacement) = movement.replacement {
        if !destination_exists || replacement.id == id {
            return Err(OCCUPIED);
        }
        return_occupant(tx, &destination, replacement, &actor).await?;
    } else if !destination_exists {
        return Err(MISSING_PRINTER);
    }
    if part.place == destination {
        return Ok(());
    }
    relocate(tx, id, movement.revision, part.place, destination, &actor).await
}

async fn return_occupant(
    tx: &mut Transaction<'_>,
    position: &Place,
    replacement: Replacement,
    actor: &Actor,
) -> ApiResult<()> {
    let Place::Printer {
        printer_id,
        position: name,
    } = position
    else {
        return Err(OCCUPIED);
    };
    // The printer lock prevents any move into or out of this position until commit.
    let select = Query::select()
        .column("revision")
        .from(PARTS)
        .and_where(Expr::col("printer_id").eq(printer_id.0))
        .and_where(Expr::col("place_name").eq(name))
        .and_where(Expr::col("id").eq(replacement.id.0))
        .take();
    let current: Option<i32> = query_tx!(tx, select, query_scalar_with, fetch_optional)
        .map_err(internal("read individual part at replacement position"))?;
    check_revision(current.ok_or(OCCUPIED)?, replacement.revision)?;
    let destination = history::return_place(tx, replacement.id).await?;
    relocate(
        tx,
        replacement.id,
        replacement.revision,
        position.clone(),
        destination,
        actor,
    )
    .await
}

async fn relocate(
    tx: &mut Transaction<'_>,
    id: PartId,
    revision: i32,
    previous: Place,
    destination: Place,
    actor: &Actor,
) -> ApiResult<()> {
    let revision = revision + 1;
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
    let event = Event::Placed {
        previous: Some(&previous),
        destination: &destination,
    };
    history::append(tx, id, revision, event, actor).await
}

async fn lock_part(
    tx: &mut Transaction<'_>,
    id: PartId,
    expected_revision: i32,
) -> ApiResult<Part> {
    let mut select = parts().and_where(Expr::col("id").eq(id.0)).take();
    lock(&mut select, tx.engine(), LockType::Update);
    let row = query_tx!(tx, select, query_as_with, fetch_optional)
        .map_err(internal("lock individual printer part"))?;
    let part = found(row)?;
    check_revision(part.revision, expected_revision)?;
    Ok(part)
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

async fn lock_printers(
    tx: &mut Transaction<'_>,
    source: Option<PrinterId>,
    destination: Option<PrinterId>,
) -> ApiResult<bool> {
    // Take both printer locks in ID order before any part row or location index
    // can block us. SQLite already reserved its writer before reading either.
    let mut printers = [source.filter(|id| Some(*id) != destination), destination];
    printers.sort_unstable_by_key(|id| id.map(|id| id.0));
    let mut destination_exists = true;
    for printer in printers.into_iter().flatten() {
        let saved = super::super::super::store::lock_part_printer(tx, printer.0)
            .await
            .map_err(internal("lock individual part printer"))?;
        if Some(printer) == destination {
            destination_exists = saved;
        }
    }
    Ok(destination_exists)
}

fn place_write(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
    {
        return OCCUPIED;
    }
    internal("save individual printer part location")(error)
}

fn encode<T: Serialize>(value: T) -> ApiResult<serde_json::Value> {
    crate::postgres::json(value).map_err(internal("encode individual printer part"))
}
