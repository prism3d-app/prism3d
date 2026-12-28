use sea_query::{BinOper, Expr, ExprTrait, Query, Returning};
use uuid::Uuid;

use crate::database::{Pool, expressions, query_pool};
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
    let changed = Expr::col(column).binary(BinOper::Custom("IS DISTINCT FROM"), value);
    let activity = "organization_updated_at";
    // Compare and stamp under the same write lock that returns the merged row.
    let query = Query::update()
        .table("projects")
        .value(column, value)
        .value(
            activity,
            Expr::case(changed, expressions::clock(pool.engine())).finally(Expr::col(activity)),
        )
        .and_where(Expr::col("id").eq(project))
        .and_where(Expr::exists(listed))
        .returning(Returning::new().columns(COLUMNS))
        .take();
    query_pool!(pool, query, query_as_with, fetch_optional)
}
