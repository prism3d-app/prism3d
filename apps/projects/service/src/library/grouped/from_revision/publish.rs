use sea_query::{Expr, ExprTrait, Func, Query, Returning};
use serde_json::Value;
use sqlx::types::Json;
use uuid::Uuid;

use super::super::SavedEntry;
use super::{ApiError, Destination, Receipt, Request, StagedFile, store};
use crate::database::{Engine, Transaction, expressions, query_tx};
use crate::library::credit::inherited::{self, Credit};

const REVISIONS: &str = "project_file_revisions";
const REVISION_CREDITS: &str = "project_revision_credits";

impl Request {
    pub(super) async fn credit(&self, tx: &mut Transaction<'_>) -> Result<Credit, ApiError> {
        let source = &self.selection.source;
        inherited::read(tx, source.project_id, source.revision_id).await
    }

    async fn destination(&self, tx: &mut Transaction<'_>) -> Result<(Uuid, &str), ApiError> {
        Ok(match &self.selection.destination {
            Destination::New { title } => {
                let (id, _) = store::create_project(tx, title, self.selection.location_id).await?;
                (id, "Model 1")
            }
            Destination::NewModel {
                project_id, name, ..
            } => (*project_id, name.as_str()),
        })
    }

    pub(super) async fn publish(
        self,
        tx: &mut Transaction<'_>,
        file: &StagedFile,
    ) -> Result<Receipt, ApiError> {
        let credit = self.credit(tx).await?;
        let (project_id, name) = self.destination(tx).await?;
        let (model, file_id) =
            store::initial_file(tx, project_id, name, &file.original.file_name).await?;
        let entry = SavedEntry {
            id: self.selection.import_id,
            file_id,
            revision_id: Uuid::new_v4(),
            model_id: Some(model),
            member: None,
            bundle_sha256: None,
        };
        self.copy_revision(tx, &entry, file, &credit.supplied)
            .await?;
        let revision = entry.revision_id;
        record_credit(credit, tx, revision).await?;
        if matches!(self.selection.destination, Destination::New { .. }) {
            store::anchor(
                tx,
                self.profile,
                self.selection.import_id,
                revision,
                Some(&self.intent),
                file.embedded.as_ref().map(|info| (info, None)),
            )
            .await?;
        }
        let receipt = Receipt {
            project_id,
            entries: Json(vec![entry]),
        };
        receipt
            .record(tx, self.profile, self.selection.import_id, &self.intent)
            .await?;
        Ok(receipt)
    }

    async fn copy_revision(
        &self,
        tx: &mut Transaction<'_>,
        entry: &SavedEntry,
        file: &StagedFile,
        supplied: &Value,
    ) -> Result<(), ApiError> {
        let original = serde_json::to_value(&file.original)
            .map_err(ApiError::internal_cause("encode copied original"))?;
        let engine = tx.engine();
        let claims = Expr::val(supplied.clone());
        let selected = &self.selection.source;
        let source = store::revision_selection(selected.project_id, selected.revision_id)
            .exprs([
                Expr::val(entry.revision_id),
                Expr::val(entry.file_id),
                Expr::val(self.profile),
                Expr::val("revision"),
            ])
            .columns([
                ("r", "id"),
                ("r", "original"),
                ("r", "manifest"),
                ("r", "manifest_sha256"),
            ])
            .exprs(
                ["source_url", "creator", "license"]
                    .map(|key| expressions::json_text(engine, claims.clone(), key)),
            )
            .and_where(expressions::same_json(
                engine,
                Expr::col(("r", "original")),
                Expr::val(original),
            ))
            .take();
        let query = Query::insert()
            .into_table(REVISIONS)
            .columns([
                "id",
                "file_id",
                "saved_by",
                "origin",
                "source_revision_id",
                "original",
                "manifest",
                "manifest_sha256",
                "source_url",
                "creator",
                "license",
            ])
            .select_from(source)
            .expect("the source supplies all copied revision fields")
            .returning(Returning::new().column("id"))
            .take();
        query_tx!(tx, query, query_with, fetch_optional)?.ok_or_else(super::conflict)?;
        Ok(())
    }
}

async fn record_credit(
    credit: Credit,
    tx: &mut Transaction<'_>,
    revision: Uuid,
) -> Result<(), ApiError> {
    let engine = tx.engine();
    let object = match engine {
        Engine::Postgres => "jsonb_build_object",
        Engine::Sqlite => "json_object",
    };
    let document = |expr| match engine {
        Engine::Postgres => expr,
        Engine::Sqlite => Func::cust("json").arg(expr).into(),
    };
    let attribution = Func::cust(object).args([
        Expr::val("method"),
        Expr::val("revision"),
        Expr::val("acquired_at"),
        expressions::json_timestamp(engine, Expr::col("saved_at")),
        Expr::val("user"),
        document(Expr::val(credit.supplied)),
        Expr::val("embedded"),
        document(Expr::val(credit.embedded)),
        Expr::val(inherited::SOURCE_CREDITS),
        document(Expr::val(credit.sources)),
    ]);
    let source = Query::select()
        .column("id")
        .expr(attribution)
        .from(REVISIONS)
        .and_where(Expr::col("id").eq(revision))
        .take();
    let query = Query::insert()
        .into_table(REVISION_CREDITS)
        .columns(["revision_id", "attribution"])
        .select_from(source)
        .expect("the saved revision supplies its ID and attribution")
        .take();
    query_tx!(tx, query, query_with, execute)?;
    Ok(())
}
