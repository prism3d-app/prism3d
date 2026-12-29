use sea_query::{Expr, ExprTrait, JoinType, Query};
use uuid::Uuid;

use super::{ApiError, Save, Saved, Source, save_conflict, store};
use crate::database::{Engine, Transaction, expressions, query_tx};

impl Save<'_> {
    pub(in crate::library::files) async fn replay(
        &self,
        tx: &mut Transaction<'_>,
    ) -> Result<Option<Saved>, ApiError> {
        let (Source::Upload(save_id) | Source::Slice(save_id, _)) = self.source else {
            return Ok(None);
        };
        let query = Query::select()
            .columns([("r", "file_id"), ("r", "id")])
            .expr_as(self.matches_receipt(tx.engine())?, "matches")
            .from_as("project_file_revisions", "r")
            .join_as(
                JoinType::InnerJoin,
                "project_files",
                "f",
                Expr::col(("f", "id")).equals(("r", "file_id")),
            )
            .join_as(
                JoinType::LeftJoin,
                "project_revision_lineage",
                "lineage",
                Expr::col(("lineage", "revision_id"))
                    .equals(("r", "id"))
                    .and(Expr::col(("lineage", "on_save"))),
            )
            .and_where(Expr::col(("r", "saved_by")).eq(self.profile))
            .and_where(Expr::col(("r", "save_id")).eq(save_id))
            .take();
        let existing: Option<(Uuid, Uuid, bool)> =
            query_tx!(tx, query, query_as_with, fetch_optional)?;
        match existing {
            Some((file_id, revision_id, true)) => Ok(Some(Saved {
                file_id,
                revision_id,
            })),
            Some(_) => Err(save_conflict()),
            None => Ok(None),
        }
    }

    fn matches_receipt(&self, engine: Engine) -> Result<Expr, sqlx::Error> {
        let slice = self.source.slice();
        let ids =
            store::is_not_distinct_from(Expr::col(("r", "slice_job_id")), slice.map(|s| s.job))
                .and(store::is_not_distinct_from(
                    Expr::col(("r", "slice_plate_id")),
                    slice.map(|s| s.metadata.plate.0),
                ));
        let recipe = Expr::col(("r", "server_slice"));
        let lineage = Expr::col(("lineage", "derivation"));
        let facts = expressions::same_json(
            engine,
            recipe.clone(),
            Expr::val(store::json_value(slice.map(|s| &s.metadata))?),
        )
        .and(expressions::same_json(
            engine,
            lineage.clone(),
            Expr::val(store::json_value(self.derivation.as_ref())?),
        ));
        let facts = if slice.is_some() {
            // Receipts created before 0011 have IDs but no recipe or on-save
            // lineage. Keep their original replay guarantee without upgrading them.
            facts.or(recipe.is_null().and(lineage.is_null()))
        } else {
            facts
        };
        Ok(Expr::col(("f", "project_id"))
            .eq(self.project)
            .and(ids)
            .and(facts)
            .and(store::is_not_distinct_from(
                Expr::col(("r", "parent_revision_id")),
                self.parent,
            ))
            .and(expressions::same_json(
                engine,
                Expr::col(("r", "original")),
                Expr::val(store::json_value(Some(&self.file.original))?),
            ))
            .and(Expr::col(("r", "source_artifact_id")).is_null())
            .and(store::is_not_distinct_from(
                Expr::col(("r", "save_model_id")),
                self.model,
            ))
            .and(store::is_not_distinct_from(
                Expr::col(("r", "source_url")),
                self.source_url.as_deref(),
            )))
    }
}
