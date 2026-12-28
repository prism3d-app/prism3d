//! Shared read projection for the Library and import receipts.
use sea_query::{
    Asterisk, Condition, Expr, ExprTrait, Func, JoinType, Order, Query, SelectStatement,
};
use uuid::Uuid;

use super::Project;
use super::organization::COLUMNS as ORGANIZATION_COLUMNS;
use crate::database::{Engine, Pool, Read, expressions, query_pool, query_read};

fn license_url(engine: Engine) -> Expr {
    let credit = Expr::col(("credit", "attribution"));
    match engine {
        Engine::Postgres => Func::cust("jsonb_extract_path_text")
            .args([credit, Expr::val("user"), Expr::val("license_url")])
            .into(),
        Engine::Sqlite => expressions::json_text(
            engine,
            expressions::json_text(engine, credit, "user"),
            "license_url",
        ),
    }
}

fn library_selection(engine: Engine) -> SelectStatement {
    let restored = Query::select()
        .expr(Expr::val(1))
        .from("project_snapshot_restores")
        .and_where(Expr::col("project_id").equals(("library", "id")))
        .take();
    let file_count = Query::select()
        .expr(Func::count(Expr::col(Asterisk)))
        .from("project_files")
        .and_where(Expr::col("project_id").equals(("library", "id")))
        .take();
    let listed_file = Expr::case(
        Expr::col(("revision", "origin")).is_in(["own_design", "attributed_import", "revision"]),
        Expr::col(("revision", "file_id")),
    )
    .finally(Expr::null());
    Query::select()
        .columns([
            ("library", "id"),
            ("library", "title"),
            ("library", "source_url"),
            ("library", "creator"),
            ("library", "license"),
            ("library", "file_name"),
            ("file", "kind"),
            ("library", "revision_id"),
            ("presentation", "embedded"),
            ("presentation", "discovery"),
            ("library", "location_id"),
            ("library", "location_name"),
            ("library", "location_revision"),
            ("library", "can_move"),
            ("revision", "original"),
        ])
        .columns(ORGANIZATION_COLUMNS.map(|column| ("project", column)))
        .expr_as(license_url(engine), "license_url")
        .expr_as(listed_file, "file_id")
        .expr_as(Expr::exists(restored), "restored")
        .expr_as(file_count, "file_count")
        .from_as("project_library", "library")
        .join_as(
            JoinType::InnerJoin,
            "projects",
            "project",
            Expr::col(("project", "id")).equals(("library", "id")),
        )
        .join_as(
            JoinType::LeftJoin,
            "project_revision_presentations",
            "presentation",
            Expr::col(("presentation", "revision_id")).equals(("library", "revision_id")),
        )
        .join_as(
            JoinType::LeftJoin,
            "project_revision_credits",
            "credit",
            Expr::col(("credit", "revision_id")).equals(("library", "revision_id")),
        )
        .join_as(
            JoinType::LeftJoin,
            "project_file_revisions",
            "revision",
            Expr::col(("revision", "id")).equals(("library", "revision_id")),
        )
        .join_as(
            JoinType::LeftJoin,
            "project_files",
            "file",
            Expr::col(("file", "id")).equals(("revision", "file_id")),
        )
        .take()
}

/// Every revision of a file keeps its extension, so the file's own name is enough.
fn holds(engine: Engine, extensions: &[String]) -> Expr {
    let mut matches = Condition::any();
    for extension in extensions {
        matches = matches.add(
            expressions::folded(engine, Expr::col("file_name")).like(format!("%.{extension}")),
        );
    }
    let files = Query::select()
        .expr(Expr::val(1))
        .from("project_files")
        .and_where(Expr::col("project_id").equals(("library", "id")))
        .cond_where(matches)
        .take();
    Expr::exists(files)
}

fn last_activity(engine: Engine) -> Expr {
    let latest_save = Query::select()
        .expr(Func::max(Expr::col(("saved", "saved_at"))))
        .from_as("project_files", "saved_file")
        .join_as(
            JoinType::InnerJoin,
            "project_file_revisions",
            "saved",
            Expr::col(("saved", "file_id")).equals(("saved_file", "id")),
        )
        .and_where(Expr::col(("saved_file", "project_id")).equals(("library", "id")))
        .take();
    let created = Expr::col(("library", "created_at"));
    let organized = Expr::col(("project", "organization_updated_at"));
    // SQLite's scalar max propagates NULL, unlike PostgreSQL's greatest.
    let candidates = [
        Func::coalesce([latest_save.into(), created.clone()]).into(),
        Func::coalesce([organized, created.clone()]).into(),
        created,
    ];
    match engine {
        Engine::Postgres => Func::greatest(candidates).into(),
        Engine::Sqlite => Func::cust("max").args(candidates).into(),
    }
}

/// Most recently updated first. With an extension, only projects that have such a file.
pub(in crate::library) async fn list(
    pool: &Pool,
    extensions: &[String],
) -> Result<Vec<Project>, sqlx::Error> {
    let engine = pool.engine();
    let query = library_selection(engine)
        .and_where_option((!extensions.is_empty()).then(|| holds(engine, extensions)))
        .order_by_expr(last_activity(engine), Order::Desc)
        .order_by(("library", "created_at"), Order::Desc)
        .order_by(("library", "id"), Order::Asc)
        .take();
    query_pool!(pool, query, query_as_with, fetch_all).map(|projects: Vec<Project>| {
        projects
            .into_iter()
            .map(Project::with_presentation)
            .collect()
    })
}

pub(in crate::library) async fn get<'a, 't: 'a>(
    db: impl Into<Read<'a, 't>>,
    id: Uuid,
) -> Result<Option<Project>, sqlx::Error> {
    let db = db.into();
    let query = library_selection(db.engine())
        .and_where(Expr::col(("library", "id")).eq(id))
        .take();
    query_read!(db, query, query_as_with, fetch_optional)
}

pub(in crate::library) async fn receipt<'a, 't: 'a>(
    db: impl Into<Read<'a, 't>>,
    profile: Uuid,
    import_id: Uuid,
) -> Result<Option<Project>, sqlx::Error> {
    let db = db.into();
    let query = library_selection(db.engine())
        .and_where(Expr::col(("library", "importing_profile_id")).eq(profile))
        .and_where(Expr::col(("library", "import_id")).eq(import_id))
        .take();
    query_read!(db, query, query_as_with, fetch_optional)
        .map(|project| project.map(Project::with_presentation))
}
