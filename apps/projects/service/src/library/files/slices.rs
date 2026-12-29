//! A released slice is an ordinary new Library file, never an edit selected
//! by a matching filename. Reuse the same validation, replay and publication.

mod batch;
mod device;
mod history;

use super::*;
use crate::database::{Transaction, query_pool, query_tx};
use prism3d_contracts::slicer_v2::{Encoding, Estimates, Format, PlateId, Settings, Target};
use prism3d_contracts::storage::objects_v1::Content;
use sea_query::{Expr, ExprTrait};
use serde::Deserialize;
use std::num::NonZeroU32;

pub use batch::{PreparedSliceBatch, SliceBatchOutput};
pub use device::{DeviceSliceSave, DeviceSliceSaved};
pub(in crate::library) use history::show as show_history;

/// The Library identity at submission, not the later head of the design file.
#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
pub struct SliceSource {
    pub project: Uuid,
    pub file: Uuid,
    pub revision: Uuid,
}

impl SliceSource {
    async fn require(self, tx: &mut Transaction<'_>) -> Result<(), ApiError> {
        let query = store::revision_selection(self.project, self.revision)
            .column(("f", "id"))
            .and_where(Expr::col(("f", "id")).eq(self.file))
            .take();
        let found: Option<Uuid> = query_tx!(tx, query, query_scalar_with, fetch_optional)?;
        found.ok_or_else(ApiError::not_found)?;
        Ok(())
    }
}

/// The recipe and integrity evidence for one selected server plate. No work
/// directory, prepared bytes, private device draft ID or access grant is saved.
#[derive(Deserialize, Serialize)]
pub struct ServerSlice {
    pub source: Option<SliceSource>,
    pub plate: PlateId,
    /// The editor ordinal, unknown for saves before result batches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<NonZeroU32>,
    pub engine_version: String,
    /// Its tag identifies the selected engine; the job guarantees a match.
    pub settings: Settings,
    pub settings_sha256: [u8; 32],
    pub target: Target,
    pub connected_printer: Option<Uuid>,
    pub input_encoding: Encoding,
    pub input_bytes: u64,
    pub input_sha256: [u8; 32],
    pub output_format: Format,
    pub output_bytes: u64,
    pub output_sha256: [u8; 32],
    pub estimates: Estimates,
}

impl ServerSlice {
    /// Match the same model revision and prepared input. A known editor
    /// ordinal distinguishes plates with identical input. The run's plate UUID
    /// can change when the editor resubmits; older recipes have no ordinal.
    #[must_use]
    pub fn matches_input(&self, fresh: &Self) -> bool {
        self.source.is_some()
            && self.source == fresh.source
            && self.input_encoding == fresh.input_encoding
            && self.input_bytes == fresh.input_bytes
            && self.input_sha256 == fresh.input_sha256
            && self
                .number
                .is_none_or(|number| Some(number) == fresh.number)
    }
}

pub(super) struct SliceReceipt {
    pub(super) job: Uuid,
    pub(super) metadata: ServerSlice,
}

/// The Library operations available to the trusted Slicer release adapter.
#[derive(Clone)]
pub struct SliceLibrary(Library);

/// The trusted release keeps the temporary read lease while saving. A
/// changed file is rejected before any permanent Storage publication.
pub struct SliceSave {
    pub profile: Uuid,
    pub project: Uuid,
    pub save_id: Uuid,
    pub name: String,
    pub job: Uuid,
    pub metadata: ServerSlice,
    pub input: File,
}

impl SliceLibrary {
    pub(crate) fn new(library: Library) -> Self {
        Self(library)
    }

    /// User and Admin can read shared projects. Never accept a matching
    /// file ID from a different project, or a newer revision of the file.
    /// # Errors
    /// Return 404 for an absent source and 503 for an unavailable owner.
    pub async fn check(&self, sources: &[SliceSource]) -> Result<(), StatusCode> {
        let mut tx = store::snapshot(&self.0.pool)
            .await
            .or(Err(StatusCode::SERVICE_UNAVAILABLE))?;
        for &source in sources {
            source.require(&mut tx).await.map_err(|error| error.0)?;
        }
        tx.commit().await.or(Err(StatusCode::SERVICE_UNAVAILABLE))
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
        let file =
            stage_output(state, &lease, &intent.name, &intent.metadata, intent.input).await?;
        let derivation = intent
            .metadata
            .source
            .filter(|source| source.project == intent.project)
            .map(|source| Derivation::slice(source.revision));
        let fields = Fields {
            save_id: Some(intent.save_id),
            slice_result: Some(SliceReceipt {
                job: intent.job,
                metadata: intent.metadata,
            }),
            derivation,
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

async fn stage_output(
    state: &Library,
    lease: &crate::library::Lease,
    stem: &str,
    metadata: &ServerSlice,
    input: File,
) -> Result<StagedFile, ApiError> {
    let limits = state.limits;
    let extension = match metadata.output_format {
        Format::Gcode => "gcode",
        Format::Bgcode => "bgcode",
        Format::SlicedThreeMf => "3mf",
    };
    let name = slice_name(stem, extension)?;
    let file = with_codec(lease.clone(), move || {
        StagedFile::stage(input, name, limits)
    })
    .await?;
    let staged = Content {
        bytes: file.original.size,
        sha256: file.original.sha256.bytes(),
    };
    let expected = Content {
        bytes: metadata.output_bytes,
        sha256: metadata.output_sha256,
    };
    if staged != expected {
        return Err(ApiError::invalid("The slice changed. Slice again."));
    }
    Ok(file)
}

impl Save<'_> {
    pub(super) async fn check_slice_source(
        &self,
        tx: &mut Transaction<'_>,
    ) -> Result<(), ApiError> {
        if let Some(source) = self.source.slice().and_then(|slice| slice.metadata.source) {
            source.require(tx).await?;
        }
        Ok(())
    }
}

pub(in crate::library) async fn show(
    State(state): State<Library>,
    _profile: Profile,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
) -> Result<Json<ServerSlice>, ApiError> {
    let Path((project, revision)) = path.map_err(|_rejection| ApiError::not_found())?;
    let query = store::revision_selection(project, revision)
        .column(("r", "server_slice"))
        .and_where(Expr::col(("r", "server_slice")).is_not_null())
        .take();
    let stored: Option<sqlx::types::Json<ServerSlice>> =
        query_pool!(&state.pool, query, query_scalar_with, fetch_optional)?;
    stored
        .map(|stored| Json(stored.0))
        .ok_or_else(ApiError::not_found)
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
