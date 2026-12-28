use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Order, Query, Returning, SelectStatement};
use uuid::Uuid;

use crate::Profile;
use crate::database::{Pool, expressions, query_pool, query_tx};

use super::{Note, NoteId, Visibility};

const TABLE: &str = "project_notes";
const AUTHOR: &str = "author_profile_id";
const COLUMNS: [&str; 5] = ["id", AUTHOR, "text", "visibility", "created_at"];

#[derive(sqlx::FromRow)]
struct StoredNote {
    id: NoteId,
    author_profile_id: Uuid,
    text: String,
    visibility: Visibility,
    created_at: DateTime<Utc>,
}

impl StoredNote {
    fn for_profile(self, profile: Profile) -> Note {
        Note {
            id: self.id,
            text: self.text,
            visibility: self.visibility,
            is_author: self.author_profile_id == profile.id(),
            created_at: self.created_at,
        }
    }
}

fn listed_project(project: Uuid) -> SelectStatement {
    Query::select()
        .column("id")
        .from("project_library")
        .and_where(Expr::col("id").eq(project))
        .take()
}

pub(super) async fn list(
    pool: &Pool,
    project: Uuid,
    profile: Profile,
) -> Result<Option<Vec<Note>>, sqlx::Error> {
    // Distinguish an empty list from a missing project in the same snapshot.
    let mut tx = pool.read().await?;
    let listed = listed_project(project);
    let id: Option<Uuid> = query_tx!(&mut tx, listed, query_scalar_with, fetch_optional)?;
    if id.is_none() {
        return Ok(None);
    }
    let visible = Expr::col(AUTHOR)
        .eq(profile.id())
        .or(Expr::col("visibility").eq(Visibility::Workspace.as_str()));
    let query = Query::select()
        .columns(COLUMNS)
        .from(TABLE)
        .and_where(Expr::col("project_id").eq(project))
        .and_where(visible)
        .order_by("created_at", Order::Asc)
        .order_by("id", Order::Asc)
        .take();
    let rows: Vec<StoredNote> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
    tx.commit().await?;
    Ok(Some(
        rows.into_iter()
            .map(|note| note.for_profile(profile))
            .collect(),
    ))
}

pub(super) async fn create(
    pool: &Pool,
    project: Uuid,
    profile: Profile,
    text: &str,
) -> Result<Option<Note>, sqlx::Error> {
    let source = listed_project(project)
        .expr(Uuid::new_v4())
        .expr(profile.id())
        .expr(text)
        .expr(expressions::clock(pool.engine()))
        .take();
    // Nothing in the request can override the database's personal default.
    let query = Query::insert()
        .into_table(TABLE)
        .columns(["project_id", "id", AUTHOR, "text", "created_at"])
        .select_from(source)
        .expect("note insert selects exactly one expression for each column")
        .returning(Returning::new().columns(COLUMNS))
        .take();
    let row: Option<StoredNote> = query_pool!(pool, query, query_as_with, fetch_optional)?;
    Ok(row.map(|note| note.for_profile(profile)))
}

pub(super) async fn set_visibility(
    pool: &Pool,
    project: Uuid,
    note: NoteId,
    profile: Profile,
    visibility: Visibility,
) -> Result<Option<Note>, sqlx::Error> {
    // The author and project predicates are part of the write, not a separate
    // preflight. Neither a shared note nor a guessed ID grants write access.
    let query = Query::update()
        .table(TABLE)
        .value("visibility", visibility.as_str())
        .and_where(Expr::col("project_id").eq(project))
        .and_where(Expr::col("id").eq(note.0))
        .and_where(Expr::col(AUTHOR).eq(profile.id()))
        .and_where(Expr::exists(listed_project(project)))
        .returning(Returning::new().columns(COLUMNS))
        .take();
    let row: Option<StoredNote> = query_pool!(pool, query, query_as_with, fetch_optional)?;
    Ok(row.map(|note| note.for_profile(profile)))
}
