use sea_query::{Expr, ExprTrait, Query, Returning};
use uuid::Uuid;

use crate::database::{Pool, query_pool};
use crate::library::organization::{Organization, Stage, Update};

pub(super) const COLUMNS: [&str; 3] = ["stage", "priority", "status"];

pub(in crate::library) async fn set_organization(
    pool: &Pool,
    project: Uuid,
    change: &Update,
) -> Result<Option<Organization>, sqlx::Error> {
    let (column, value) = match change {
        Update::Stage { value } => ("stage", value.as_ref().map(Stage::as_str)),
        Update::Priority { value } => ("priority", Some(value.as_str())),
        Update::Status { value } => ("status", Some(value.as_str())),
    };
    let listed = Query::select()
        .expr(Expr::val(1))
        .from("project_library")
        .and_where(Expr::col("id").eq(project))
        .take();
    // One statement updates only the chosen column and reads the resulting row
    // under the same write lock, even when another profile is editing it.
    let query = Query::update()
        .table("projects")
        .value(column, value)
        .and_where(Expr::col("id").eq(project))
        .and_where(Expr::exists(listed))
        .returning(Returning::new().columns(COLUMNS))
        .take();
    query_pool!(pool, query, query_as_with, fetch_optional)
}
