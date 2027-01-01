use sea_query::Query;
use uuid::Uuid;

use crate::database::{Transaction, query_tx};
use crate::error::ApiResult;

use super::super::input::NewPart;
use super::{
    Actor, MISSING_PRINTER, PARTS, PartId, PlaceColumns, encode, history, lock_printers,
    place_write,
};

pub(in super::super) async fn add(
    tx: &mut Transaction<'_>,
    mut new: NewPart,
    actor: Actor,
) -> ApiResult<Vec<PartId>> {
    if !lock_printers(tx, None, new.place.printer()).await? {
        return Err(MISSING_PRINTER);
    }
    let mut ids = Vec::new();
    let generate_codes = new.details.code.is_none();
    for _ in 0..new.quantity {
        let id = PartId(Uuid::new_v4());
        if generate_codes {
            // Use the whole ID: generated labels cannot alias another stored
            // generated label, even after retirement. Explicit codes remain user text.
            new.details.code = Some(format!("P-{:X}", id.0.hyphenated()));
        }
        insert_part(tx, id, &new).await?;
        let event = history::Event::Placed {
            previous: None,
            destination: &new.place,
        };
        history::append(tx, id, 1, event, &actor).await?;
        ids.push(id);
    }
    Ok(ids)
}

async fn insert_part(tx: &mut Transaction<'_>, id: PartId, new: &NewPart) -> ApiResult<()> {
    let (kind, name, printer) = PlaceColumns::values(&new.place);
    let details = encode(&new.details)?;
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
    Ok(())
}
