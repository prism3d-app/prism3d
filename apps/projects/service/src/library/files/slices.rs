//! A released slice is an ordinary new Library file, never an edit selected
//! by a matching filename. Reuse the same validation, replay and publication.

use super::*;
use crate::database::query_tx;
use prism3d_contracts::storage::objects_v1::Content;
use sea_query::{Expr, ExprTrait};

#[derive(Clone)]
pub struct SliceLibrary(Library);

/// The trusted release keeps the temporary read lease while saving. A
/// changed file is rejected before any permanent Storage publication.
pub struct SliceSave {
    pub profile: Uuid,
    pub project: Uuid,
    pub save_id: Uuid,
    pub name: String,
    pub extension: &'static str,
    pub result: (Uuid, Uuid),
    pub input: File,
    pub expected: Content,
}

impl SliceLibrary {
    pub(crate) fn new(library: Library) -> Self {
        Self(library)
    }

    /// Member and Admin can read shared projects. Never accept a matching
    /// file ID from a different project, or a newer revision of the file.
    /// # Errors
    /// Return 404 for an absent source and 503 for an unavailable owner.
    pub async fn check(&self, sources: &[(Uuid, Uuid, Uuid)]) -> Result<(), StatusCode> {
        let mut tx = store::snapshot(&self.0.pool)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        for &(project, file, revision) in sources {
            let query = store::revision_selection(project, revision)
                .column(("f", "id"))
                .and_where(Expr::col(("f", "id")).eq(file))
                .take();
            let found: Option<Uuid> = query_tx!(&mut tx, query, query_scalar_with, fetch_optional)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            found.ok_or(StatusCode::NOT_FOUND)?;
        }
        tx.commit()
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
    }

    /// Save a new revision with the ordinary Library idempotency key.
    /// # Errors
    /// Refuse a missing destination, changed bytes, or invalid save.
    pub async fn save(&self, intent: SliceSave) -> Result<Uuid, StatusCode> {
        self.publish(intent).await.map_err(|error| error.0)
    }

    async fn publish(&self, intent: SliceSave) -> Result<Uuid, ApiError> {
        let state = &self.0;
        let binding = store::writer_location(&state.pool, intent.project, false).await?;
        let lease = state.begin_transfer()?;
        let limits = state.limits;
        let name = slice_name(&intent.name, intent.extension)?;
        let file = with_codec(lease.clone(), move || {
            StagedFile::stage(intent.input, name, limits)
        })
        .await?;
        if file.original.size != intent.expected.bytes
            || file.original.sha256.bytes() != intent.expected.sha256
        {
            return Err(ApiError::invalid("The slice changed. Slice again."));
        }
        let fields = Fields {
            save_id: Some(intent.save_id),
            slice_result: Some(intent.result),
            ..Fields::default()
        };
        let destination = Destination {
            profile: Profile(intent.profile),
            project: intent.project,
            binding,
        };
        let (_, Json(saved)) = publish_file(state, destination, lease, file, fields).await?;
        Ok(saved.revision_id)
    }
}

fn slice_name(stem: &str, extension: &str) -> Result<String, ApiError> {
    file_name(stem)?;
    if let Some((_, suffix)) = stem.rsplit_once('.')
        && ["gcode", "bgcode", "3mf"]
            .iter()
            .any(|known| suffix.eq_ignore_ascii_case(known))
    {
        return Err(ApiError::invalid(
            "Enter a name without a sliced file extension.",
        ));
    }
    file_name(&format!("{stem}.{extension}"))
}
