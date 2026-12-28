//! One editing session holds a file at a time. The lock is for the session, not
//! the person, so the same profile in another tab is a different holder.
use axum::extract::rejection::PathRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, OnConflict, Query, SelectStatement};
use serde::Serialize;
use uuid::Uuid;

use super::{ApiError, Library};
use crate::Profile;
use crate::database::{Engine, Transaction, expressions, query_tx};

/// How long a session keeps a file after it was last active.
const IDLE_MINUTES: i32 = 30;
const TAKEN: &str = "Someone else is editing this file. Try again when they have finished.";

/// Who holds a file. The session is left out, because it is what proves the holder.
#[derive(Serialize, sqlx::FromRow)]
struct Holder {
    held_by: Uuid,
    expires_at: DateTime<Utc>,
}

#[derive(Serialize)]
struct Lock {
    holder: Option<Holder>,
}

#[derive(Serialize)]
struct Taken {
    error: &'static str,
    #[serde(flatten)]
    holder: Holder,
}

pub(super) fn routes() -> Router<Library> {
    Router::new()
        .route("/api/projects/library/{id}/files/{file}/lock", get(show))
        .route(
            "/api/projects/library/{id}/files/{file}/lock/{session}",
            put(hold).delete(release),
        )
}

async fn require_file(tx: &mut Transaction<'_>, project: Uuid, file: Uuid) -> Result<(), ApiError> {
    let query = Query::select()
        .column("id")
        .from("project_files")
        .and_where(Expr::col("project_id").eq(project))
        .and_where(Expr::col("id").eq(file))
        .take();
    query_tx!(tx, query, query_with, fetch_optional)?.ok_or_else(ApiError::not_found)
}

/// A grouped save checks the lock long after its transaction began, so this and
/// the end of a lock go by the clock and not by the time of the transaction.
fn live(engine: Engine, file: Uuid) -> SelectStatement {
    Query::select()
        .expr_as(Expr::col("profile_id"), "held_by")
        .column("expires_at")
        .from("project_file_locks")
        .and_where(Expr::col("file_id").eq(file))
        .and_where(Expr::col("expires_at").gt(expressions::clock(engine)))
        .take()
}

async fn show(
    State(state): State<Library>,
    _profile: Profile,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
) -> Result<Json<Lock>, ApiError> {
    let Path((project, file)) = path.map_err(|_rejection| ApiError::not_found())?;
    let mut tx = state.pool.read().await?;
    require_file(&mut tx, project, file).await?;
    let query = live(tx.engine(), file);
    let holder = query_tx!(&mut tx, query, query_as_with, fetch_optional)?;
    Ok(Json(Lock { holder }))
}

/// Take the lock, or keep it for another half hour. Send this again while the
/// person or an agent is active.
async fn hold(
    State(state): State<Library>,
    profile: Profile,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
) -> Result<Response, ApiError> {
    let Path((project, file, session)) = path.map_err(|_rejection| ApiError::not_found())?;
    let mut tx = state.pool.begin().await?;
    require_file(&mut tx, project, file).await?;
    let engine = tx.engine();
    let held = |column: &'static str| Expr::col(("project_file_locks", column));
    let mut replace = OnConflict::column("file_id");
    replace
        .update_columns(["session_id", "profile_id", "expires_at"])
        .action_and_where(
            held("session_id")
                .eq(session)
                .and(held("profile_id").eq(profile.0))
                .or(held("expires_at").lte(expressions::clock(engine))),
        );
    let query = Query::insert()
        .into_table("project_file_locks")
        .columns(["file_id", "session_id", "profile_id", "expires_at"])
        .values_panic([
            Expr::val(file),
            Expr::val(session),
            Expr::val(profile.0),
            expressions::after_minutes(engine, IDLE_MINUTES),
        ])
        .on_conflict(replace)
        .take();
    let is_ours = query_tx!(&mut tx, query, query_with, execute)?.rows_affected() == 1;
    let query = live(engine, file);
    let holder: Holder = query_tx!(&mut tx, query, query_as_with, fetch_one)?;
    tx.commit().await?;
    if is_ours {
        return Ok(Json(Lock {
            holder: Some(holder),
        })
        .into_response());
    }
    let error = TAKEN;
    Ok((StatusCode::CONFLICT, Json(Taken { error, holder })).into_response())
}

/// The same answer whether or not the session still had it.
async fn release(
    State(state): State<Library>,
    profile: Profile,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
) -> Result<StatusCode, ApiError> {
    let Path((project, file, session)) = path.map_err(|_rejection| ApiError::not_found())?;
    let mut tx = state.pool.begin().await?;
    require_file(&mut tx, project, file).await?;
    let query = Query::delete()
        .from_table("project_file_locks")
        .and_where(Expr::col("file_id").eq(file))
        .and_where(Expr::col("session_id").eq(session))
        .and_where(Expr::col("profile_id").eq(profile.0))
        .take();
    query_tx!(&mut tx, query, query_with, execute)?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A new revision needs the lock only while another session has it. A session
/// whose lock ran out can still save, because no revision is ever replaced.
pub(super) async fn check(
    tx: &mut Transaction<'_>,
    file: Uuid,
    profile: Uuid,
    session: Option<Uuid>,
) -> Result<(), ApiError> {
    let ours = Expr::col("profile_id")
        .eq(profile)
        .and(Expr::col("session_id").eq(session.unwrap_or_default()));
    let mut query = live(tx.engine(), file);
    query.and_where(ours.not());
    match query_tx!(tx, query, query_with, fetch_optional)? {
        Some(()) => Err(ApiError(StatusCode::CONFLICT, TAKEN)),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests;
