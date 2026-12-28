//! Project-level credit and idempotent start receipts, independent of any file.
use axum::http::StatusCode;
use sea_query::{Expr, ExprTrait, Query};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::create_project;
use crate::database::{Transaction, query_tx};
use crate::library::{ApiError, Profile};

const STARTERS: &str = "project_starters";

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(transparent)]
pub(in crate::library) struct StartId(Uuid);

pub(in crate::library) struct Starter<'a> {
    pub location_id: Uuid,
    pub title: String,
    pub source_url: Option<&'a str>,
    pub creator: Option<&'a str>,
    pub license: Option<&'a str>,
}

pub(in crate::library) struct Intent([u8; 32]);

impl Starter<'_> {
    pub(in crate::library) fn intent(&self) -> Result<Intent, ApiError> {
        // Bind the original location, not the project's location after a move.
        let bytes = serde_json::to_vec(&(
            "library-start:v1",
            self.location_id,
            &self.title,
            self.source_url,
            self.creator,
            self.license,
        ))
        .map_err(ApiError::internal_cause("encode Library start intent"))?;
        Ok(Intent(Sha256::digest(bytes).into()))
    }

    pub(in crate::library) async fn insert(
        &self,
        tx: &mut Transaction<'_>,
        profile: Profile,
        id: StartId,
        intent: &Intent,
    ) -> Result<Uuid, sqlx::Error> {
        let (project, _) = create_project(tx, &self.title, self.location_id).await?;
        let query = Query::insert()
            .into_table(STARTERS)
            .columns([
                "project_id",
                "source_url",
                "creator",
                "license",
                "profile_id",
                "start_id",
                "intent_sha256",
            ])
            .values_panic([
                Expr::val(project),
                Expr::val(self.source_url),
                Expr::val(self.creator),
                Expr::val(self.license),
                Expr::val(profile.0),
                Expr::val(id.0),
                Expr::val(intent.0.as_slice()),
            ])
            .take();
        query_tx!(tx, query, query_with, execute)?;
        Ok(project)
    }
}

impl Intent {
    pub(in crate::library) async fn replay(
        &self,
        tx: &mut Transaction<'_>,
        profile: Profile,
        id: StartId,
    ) -> Result<Option<Uuid>, ApiError> {
        let query = Query::select()
            .column("project_id")
            .expr(Expr::col("intent_sha256").eq(self.0.as_slice()))
            .from(STARTERS)
            .and_where(Expr::col("profile_id").eq(profile.0))
            .and_where(Expr::col("start_id").eq(id.0))
            .take();
        match query_tx!(tx, query, query_as_with, fetch_optional)? {
            None => Ok(None),
            Some((project, true)) => Ok(Some(project)),
            Some((_, false)) => Err(ApiError(
                StatusCode::CONFLICT,
                "This start ID was used for a different project or location.",
            )),
        }
    }
}

/// Copy frozen summary metadata only. An anchored snapshot instead copies
/// its original revision anchor as part of graph restoration.
pub(in crate::library) async fn restore(
    tx: &mut Transaction<'_>,
    snapshot: Uuid,
    project: Uuid,
) -> Result<bool, sqlx::Error> {
    let source = Query::select()
        .expr(project)
        .columns([("s", "source_url"), ("s", "creator"), ("s", "license")])
        .from_as("project_snapshots", "s")
        .inner_join(
            STARTERS,
            Expr::col((STARTERS, "project_id")).equals(("s", "project_id")),
        )
        .and_where(Expr::col(("s", "id")).eq(snapshot))
        .take();
    let query = Query::insert()
        .into_table(STARTERS)
        .columns(["project_id", "source_url", "creator", "license"])
        .select_from(source)
        .expect("snapshot summary supplies all starter metadata")
        .take();
    Ok(query_tx!(tx, query, query_with, execute)?.rows_affected() == 1)
}
