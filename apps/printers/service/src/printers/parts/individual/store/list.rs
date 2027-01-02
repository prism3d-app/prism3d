use sea_query::{Expr, ExprTrait};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Pool, query_pool};
use crate::error::{ApiResult, internal};

use super::super::wear::{self, Totals};
use super::{Actor, PARTS, Part, PartRow, history, parts};

#[derive(Serialize)]
pub(in crate::printers::parts::individual) struct ListedPart {
    #[serde(flatten)]
    part: Part,
    return_shelf: Option<String>,
    wear: Totals,
    #[serde(skip_serializing_if = "Option::is_none")]
    fitted_source: Option<FittedSource>,
}

/// Only the attribution the Fitted screen needs, not factory versions or device IDs.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum FittedSource {
    Person { profile_id: Uuid },
    Printer,
    Factory,
}

impl From<Actor> for FittedSource {
    fn from(actor: Actor) -> Self {
        match actor {
            Actor::Person { profile_id } => Self::Person { profile_id },
            Actor::Printer { .. } => Self::Printer,
            Actor::Factory { .. } => Self::Factory,
        }
    }
}

#[derive(sqlx::FromRow)]
struct ListedRow {
    #[sqlx(flatten)]
    part: PartRow,
    return_shelf: Option<String>,
    #[sqlx(flatten)]
    wear: Totals,
    #[sqlx(json(nullable))]
    fitted_actor: Option<Actor>,
}

pub(in crate::printers::parts::individual) async fn list(
    pool: &Pool,
) -> ApiResult<Vec<ListedPart>> {
    // One snapshot for current revisions and their previews. History's
    // (part_id, part_revision) key supports the newest-first lookup.
    let shelf = history::return_shelf()
        .and_where(Expr::col("part_id").eq(Expr::col((PARTS, "id"))))
        .take();
    let mut select = parts();
    wear::with_totals(&mut select, None);
    let select = select
        .expr_as(shelf, "return_shelf")
        .expr_as(history::fitted_actor(), "fitted_actor")
        .take();
    let rows: Vec<ListedRow> = query_pool!(pool, select, query_as_with, fetch_all)
        .map_err(internal("list individual printer parts"))?;
    let mut parts = rows
        .into_iter()
        .map(|row| {
            Ok(ListedPart {
                part: row.part.read()?,
                return_shelf: row.return_shelf,
                wear: row.wear,
                fitted_source: row.fitted_actor.map(FittedSource::from),
            })
        })
        .collect::<ApiResult<Vec<_>>>()?;
    parts.sort_by_cached_key(|row| (row.part.details.name.to_lowercase(), row.part.id.0));
    Ok(parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::printers::parts::individual::PrinterId;
    use serde_json::json;

    #[test]
    fn a_reported_fitting_does_not_expose_a_device_identifier() {
        let source = FittedSource::from(Actor::Printer {
            printer_id: PrinterId(Uuid::nil()),
        });
        assert_eq!(
            serde_json::to_value(source).unwrap(),
            json!({"kind": "printer"})
        );
    }
}
