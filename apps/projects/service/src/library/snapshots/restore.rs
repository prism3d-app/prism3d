//! Fork instead of rewinding the source. The new project references the
//! same immutable content at the same location, but shares no editable paths.
use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use sea_query::{Expr, ExprTrait, Query, Returning};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ApiError, Library, Profile, SnapshotPath, conflict, label, store, summary};
use crate::database::{Transaction, expressions, query_tx};
use crate::library::working;

mod sqlite;

const RESTORES: &str = "project_snapshot_restores";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Restore {
    request_id: Uuid,
    location_revision: Uuid,
    title: String,
}

#[derive(Serialize)]
pub(super) struct Restored {
    project_id: Uuid,
}

impl Restore {
    async fn replay(
        &self,
        tx: &mut Transaction<'_>,
        source: Uuid,
        snapshot: Uuid,
        profile: Uuid,
    ) -> Result<Option<Restored>, ApiError> {
        let query = Query::select()
            .column("project_id")
            .expr(
                Expr::col("snapshot_id")
                    .eq(snapshot)
                    .and(Expr::col("location_revision").eq(self.location_revision))
                    .and(Expr::col("title").eq(self.title.as_str())),
            )
            .from(RESTORES)
            .and_where(Expr::col("source_project_id").eq(source))
            .and_where(Expr::col("restored_by").eq(profile))
            .and_where(Expr::col("request_id").eq(self.request_id))
            .take();
        let receipt: Option<(Uuid, bool)> = query_tx!(tx, query, query_as_with, fetch_optional)?;
        match receipt {
            None => Ok(None),
            Some((_, false)) => Err(conflict("This request already restored another project.")),
            Some((project_id, true)) => Ok(Some(Restored { project_id })),
        }
    }

    async fn fork(
        &self,
        tx: &mut Transaction<'_>,
        source: Uuid,
        snapshot: Uuid,
        profile: Uuid,
    ) -> Result<Uuid, ApiError> {
        let location = Query::select()
            .expr(expressions::uuid(tx.engine()))
            .expr(self.title.as_str())
            .column("location_id")
            .from("projects")
            .and_where(Expr::col("id").eq(source))
            .and_where(Expr::col("location_revision").eq(self.location_revision))
            .take();
        let query = Query::insert()
            .into_table("projects")
            .columns(["id", "title", "location_id"])
            .select_from(location)
            .expect("the matching source supplies the fork ID, title and location")
            .returning(Returning::new().column("id"))
            .take();
        let id: Uuid = query_tx!(tx, query, query_scalar_with, fetch_optional)?
            .ok_or_else(|| conflict("The storage location changed. Refresh before restoring."))?;
        let query = Query::insert()
            .into_table(RESTORES)
            .columns([
                "source_project_id",
                "snapshot_id",
                "location_revision",
                "restored_by",
                "request_id",
                "title",
                "project_id",
            ])
            .values_panic([
                Expr::val(source),
                Expr::val(snapshot),
                Expr::val(self.location_revision),
                Expr::val(profile),
                Expr::val(self.request_id),
                Expr::val(self.title.as_str()),
                Expr::val(id),
            ])
            .take();
        query_tx!(tx, query, query_with, execute)?;
        let starter = store::starter::restore(tx, snapshot, id).await?;
        copy_snapshot_records(tx, snapshot, id, profile, u64::from(!starter)).await?;
        Ok(id)
    }
}

async fn copy_snapshot_records(
    tx: &mut Transaction<'_>,
    snapshot: Uuid,
    project: Uuid,
    profile: Uuid,
    expected_imports: u64,
) -> Result<(), ApiError> {
    let Transaction::Postgres(conn) = tx else {
        return sqlite::copy(tx, snapshot, project, profile, expected_imports).await;
    };
    // PostgreSQL's writable CTEs share one set of materialized ID mappings
    // and let the whole copied graph satisfy its foreign keys in one statement.
    // ast-grep-ignore: owner-handwritten-query
    let imports = sqlx::query(include_str!("restore.sql"))
        .bind(snapshot)
        .bind(project)
        .bind(profile)
        .execute(&mut **conn)
        .await?;
    if imports.rows_affected() != expected_imports {
        return Err(ApiError::internal("restore Library import"));
    }
    Ok(())
}

pub(super) async fn copy(
    State(state): State<Library>,
    profile: Profile,
    path: SnapshotPath,
    body: Result<Json<Restore>, JsonRejection>,
) -> Result<(StatusCode, Json<Restored>), ApiError> {
    let Path((source, snapshot)) = path.map_err(|_rejection| ApiError::not_found())?;
    let mut tx = store::lock_writer(&state.pool, source).await?;
    summary(&mut tx, source, snapshot).await?;
    let Json(mut request) =
        body.map_err(|_rejection| ApiError::invalid("Provide valid restore details."))?;
    request.title = label(
        &request.title,
        160,
        "Use a project title of 1 to 160 characters.",
    )?;
    if let Some(previous) = request.replay(&mut tx, source, snapshot, profile.0).await? {
        return Ok((StatusCode::OK, Json(previous)));
    }
    let lease = state.begin_transfer()?;
    let project_id = request.fork(&mut tx, source, snapshot, profile.0).await?;
    working::commit(&state, tx, project_id, Some(lease), None).await?;
    Ok((StatusCode::CREATED, Json(Restored { project_id })))
}
