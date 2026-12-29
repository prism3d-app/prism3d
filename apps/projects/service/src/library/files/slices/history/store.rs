use sea_query::{
    BinOper, Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement, WindowStatement,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::super::SliceSource;
use super::{Previous, Selection};
use crate::database::{Engine, Pool, expressions, query_tx};
use crate::library::{ApiError, store};

// Keep the compare list and the amount of recipe data sent per request small.
const MAX_PREVIOUS: u64 = 12;

pub(super) async fn previous(
    pool: &Pool,
    project: Uuid,
    revision: Uuid,
    selection: Selection,
) -> Result<Vec<Previous>, ApiError> {
    let mut tx = store::snapshot(pool).await?;
    let source_file = store::revision_selection(project, revision)
        .column(("f", "id"))
        .take();
    let file = query_tx!(&mut tx, source_file, query_scalar_with, fetch_optional)?
        .ok_or_else(ApiError::not_found)?;
    let source = SliceSource {
        project,
        revision,
        file,
    };
    let query = Query::select()
        .columns(["revision_id", "file_name", "revision", "recipe"])
        .from_subquery(ranked_tips(tx.engine(), source, selection), "candidate")
        .and_where(Expr::col("rank").eq(1))
        .order_by("saved_at", Order::Desc)
        .order_by("revision_id", Order::Desc)
        .limit(MAX_PREVIOUS)
        .take();
    let previous = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    tx.commit().await?;
    Ok(previous)
}

fn ranked_tips(engine: Engine, source: SliceSource, selection: Selection) -> SelectStatement {
    let rank = WindowStatement::partition_by(("r", "file_id"))
        .order_by(("r", "revision_number"), Order::Desc)
        .take();
    Query::select()
        .expr_as(Expr::col(("r", "id")), "revision_id")
        .expr_as(store::revision_file_name(engine, "r", "f"), "file_name")
        .expr_as(Expr::col(("r", "revision_number")), "revision")
        .expr_as(Expr::col(("r", "server_slice")), "recipe")
        .column(("r", "saved_at"))
        .expr_window_as(Func::cust("row_number"), rank, "rank")
        .from_as("project_files", "f")
        .join_as(
            JoinType::InnerJoin,
            "project_file_revisions",
            "r",
            Expr::col(("r", "file_id")).equals(("f", "id")),
        )
        .and_where(Expr::col(("f", "project_id")).eq(source.project))
        .and_where(Expr::col(("f", "kind")).eq("sliced"))
        .and_where(Expr::col(("r", "server_slice")).is_not_null())
        .and_where(Expr::exists(children()).not())
        .and_where(source_matches(engine, source))
        .and_where(plate_matches(engine, selection))
        .take()
}

fn children() -> SelectStatement {
    // A superseded revision is not a save target, even if its child has no recipe.
    Query::select()
        .expr(1)
        .from_as("project_file_revisions", "child")
        .and_where(Expr::col(("child", "parent_revision_id")).equals(("r", "id")))
        .take()
}

fn source_matches(engine: Engine, source: SliceSource) -> Expr {
    let stored = recipe_field("source");
    expressions::json_text(engine, stored.clone(), "project")
        .eq(source.project.to_string())
        .and(expressions::json_text(engine, stored.clone(), "file").eq(source.file.to_string()))
        .and(expressions::json_text(engine, stored, "revision").eq(source.revision.to_string()))
}

fn plate_matches(engine: Engine, selection: Selection) -> Expr {
    let number = recipe_field("number").cast_as("text");
    // Older recipes did not record an ordinal. Keep them as candidates; the
    // caller can distinguish multiple matches without relying on a file name.
    let ordinal = number
        .clone()
        .is_null()
        // Use JSON text, so neither a string nor a fractional number can match.
        .or(number.is_in(["null".to_owned(), selection.number.to_string()]));
    json_equals(
        engine,
        recipe_field("input_sha256"),
        json!(selection.input_sha256),
    )
    .and(json_equals(
        engine,
        recipe_field("output_format"),
        json!(selection.format),
    ))
    .and(ordinal)
}

fn recipe_field(key: &'static str) -> Expr {
    Expr::col(("r", "server_slice")).binary(BinOper::Custom("->"), Expr::val(key).cast_as("text"))
}

fn json_equals(engine: Engine, field: Expr, expected: Value) -> Expr {
    // Preserve JSON types (a string "1" is not an ordinal); SQLite extracts
    // JSON text, so normalize arrays written with insignificant whitespace.
    match engine {
        Engine::Postgres => field.eq(expected),
        Engine::Sqlite => {
            let compact = |value| Expr::from(Func::cust("json").arg(value));
            compact(field).eq(compact(Expr::val(expected)))
        }
    }
}
