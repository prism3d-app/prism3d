//! The device snapshot and the result have separate bytes and share a commit.
use std::fs::File;

use axum::{extract::Multipart, http::StatusCode};
use prism3d_contracts::slicer_v2::publication::DeviceDestination as Destination;
use sea_query::{Func, Query};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::time::timeout;
use uuid::Uuid;

use super::{ServerSlice, SliceLibrary, SliceReceipt, SliceSource, stage_output};
use crate::database::{Engine, Transaction, query_tx};
use crate::library::files::{Derivation, Save, Saved, Source};
use crate::library::grouped::{self, Receipt, SavedEntry};
use crate::library::original::{Original, StagedFile, StagedOriginal};
use crate::library::{
    ApiError, Import, Lease, Library, cleanup, credit, intake, settings, store, upload, with_codec,
    working,
};

/// The trusted result and untrusted original upload for one admitted device job.
pub struct DeviceSliceSave {
    pub profile: Uuid,
    pub job: Uuid,
    pub metadata: ServerSlice,
    pub output: File,
    pub upload: Multipart,
}

/// Both permanent revisions of the paired save.
pub struct DeviceSliceSaved {
    pub project_id: Uuid,
    pub source_revision_id: Uuid,
    pub revision_id: Uuid,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    save_id: Uuid,
    destination: Destination,
    name: String,
}

pub(super) async fn receive<P: DeserializeOwned>(
    body: Multipart,
    plan_limit: usize,
) -> Result<(P, String, File), ApiError> {
    timeout(upload::UPLOAD_TIMEOUT, read(body, plan_limit))
        .await
        .map_err(|_elapsed| ApiError(StatusCode::REQUEST_TIMEOUT, "Upload timed out."))?
}

async fn read<P: DeserializeOwned>(
    mut body: Multipart,
    plan_limit: usize,
) -> Result<(P, String, File), ApiError> {
    let mut plan = None;
    let mut source = None;
    while let Some(field) = body.next_field().await.map_err(upload::multipart_failed)? {
        match (field.name(), field.file_name()) {
            (Some("plan"), None) if plan.is_none() => {
                let text = upload::read_bounded_text(field, plan_limit).await?;
                // Keep parser details from the untrusted plan out of the public reply.
                plan = Some(serde_json::from_str(&text).map_err(|_parse_error| invalid_plan())?);
            }
            (Some("source"), Some(name)) if source.is_none() => {
                let name = upload::design_name(name)?;
                let file = upload::Scratch::default().spool(field).await?;
                source = Some((name, file));
            }
            _ => return Err(invalid_plan()),
        }
    }
    let (name, file) = source.ok_or_else(invalid_plan)?;
    Ok((plan.ok_or_else(invalid_plan)?, name, file))
}

fn invalid_plan() -> ApiError {
    ApiError::invalid("Send one save plan and the original design file.")
}

struct Request {
    profile: Uuid,
    plan: Plan,
    job: Uuid,
    metadata: ServerSlice,
    fingerprint: [u8; 32],
}

impl Request {
    fn fingerprint(
        plan: &Plan,
        job: Uuid,
        output: &ServerSlice,
        source: &Original,
    ) -> Result<[u8; 32], ApiError> {
        // The browser original is a snapshot, not the prepared plate input.
        // The recipe binds the latter and the exact verified server result.
        let encoded = serde_json::to_vec(&("device-slice:v1", plan, job, output, source))
            .map_err(ApiError::internal_cause("encode paired save intent"))?;
        Ok(Sha256::digest(encoded).into())
    }

    async fn replay(&self, tx: &mut Transaction<'_>) -> Result<Option<DeviceSliceSaved>, ApiError> {
        Receipt::replay(tx, self.profile, self.plan.save_id, &self.fingerprint)
            .await?
            .map(DeviceSliceSaved::from_receipt)
            .transpose()
    }
}

pub(super) async fn lock_receipt(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    save_id: Uuid,
) -> Result<(), ApiError> {
    if tx.engine() == Engine::Postgres {
        // Identical saves must not race for the same staged Storage
        // objects. Lock only this receipt; no project row is held for I/O.
        let identity = format!("device-slice:{profile}:{save_id}");
        let key = Func::cust("hashtextextended").arg(identity).arg(9_i64);
        let lock = Query::select()
            .expr(Func::cust("pg_advisory_xact_lock").arg(key))
            .take();
        query_tx!(tx, lock, query_with, execute)?;
    }
    Ok(())
}

pub(super) async fn binding(
    tx: &mut Transaction<'_>,
    destination: &Destination,
) -> Result<(Uuid, Option<Uuid>), ApiError> {
    match *destination {
        Destination::Existing { project_id } => {
            let (location, revision) = store::writer_location(tx, project_id, false).await?;
            Ok((location, Some(revision)))
        }
        Destination::New { ref title } => {
            grouped::valid_title(title)?;
            Ok((settings::default_id(tx).await?, None))
        }
    }
}

pub(super) async fn lock_writer(
    tx: &mut Transaction<'_>,
    destination: &Destination,
) -> Result<Option<(Uuid, Uuid)>, ApiError> {
    let current = match *destination {
        Destination::Existing { project_id } => {
            Some(store::writer_location(&mut *tx, project_id, true).await?)
        }
        Destination::New { .. } => None,
    };
    settings::lock(tx).await?;
    Ok(current)
}

impl SliceLibrary {
    /// Publish the original device model and selected result as one Library save.
    /// # Errors
    /// Refuse a changed intent, an invalid upload, missing storage or a moved project.
    pub async fn save_device(
        &self,
        intent: DeviceSliceSave,
    ) -> Result<DeviceSliceSaved, StatusCode> {
        self.publish_device(intent).await.map_err(|error| error.0)
    }

    async fn publish_device(&self, intent: DeviceSliceSave) -> Result<DeviceSliceSaved, ApiError> {
        let state = &self.0;
        if intent.metadata.source.is_some() {
            return Err(invalid_plan());
        }
        let lease = state.begin_transfer()?;
        let (plan, name, file) = receive(intent.upload, crate::MAX_IMPORT_TEXT_BYTES).await?;
        let original =
            with_codec(lease.clone(), move || StagedOriginal::capture(file, name)).await?;
        let fingerprint =
            Request::fingerprint(&plan, intent.job, &intent.metadata, &original.original)?;
        let request = Request {
            profile: intent.profile,
            plan,
            job: intent.job,
            metadata: intent.metadata,
            fingerprint,
        };
        request.commit(state, lease, original, intent.output).await
    }
}

impl Request {
    async fn commit(
        self,
        state: &Library,
        lease: Lease,
        original: StagedOriginal,
        output: File,
    ) -> Result<DeviceSliceSaved, ApiError> {
        let receipt_guard = state
            .pool
            .slice_publication(self.profile, self.plan.save_id)
            .await;
        let mut tx = state.pool.begin().await?;
        lock_receipt(&mut tx, self.profile, self.plan.save_id).await?;
        if let Some(saved) = self.replay(&mut tx).await? {
            return Ok(saved);
        }
        let (location, revision) = binding(&mut tx, &self.plan.destination).await?;
        settings::reserve(&mut tx, location).await?;
        let backend = settings::backend(&mut tx, state, location).await?;
        let staged = tx
            .during_io(Box::pin(async {
                let limits = state.limits;
                let source = with_codec(lease.clone(), move || original.validate(limits)).await?;
                let result =
                    stage_output(state, &lease, &self.plan.name, &self.metadata, output).await?;
                let files = [source, result];
                let leftovers = cleanup::expect(&state.pool, location, &files).await?;
                grouped::store_group(
                    &files,
                    |file| file.storage_deadline(&backend),
                    |file| file.store(&backend, &lease),
                )
                .await?;
                Ok::<_, ApiError>((files, leftovers))
            }))
            .await;
        let current = lock_writer(&mut tx, &self.plan.destination).await?;
        if let Some(saved) = self.replay(&mut tx).await? {
            return Ok(saved);
        }
        if current != revision.map(|revision| (location, revision)) {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "The project moved. Reload it and try again.",
            ));
        }
        let ([source, result], leftovers) = staged?;
        let receipt = self.publish(&mut tx, location, &source, &result).await?;
        cleanup::stored(&mut tx, leftovers).await?;
        backend.confirm_binding().await?;
        let saved = DeviceSliceSaved::from_receipt(receipt)?;
        working::mark(state, &mut tx, saved.project_id).await?;
        tx.commit().await?;
        drop(receipt_guard);
        working::refresh_committed(state, saved.project_id, Some(lease), None).await;
        Ok(saved)
    }

    async fn publish(
        self,
        tx: &mut Transaction<'_>,
        location: Uuid,
        source: &StagedFile,
        result: &StagedFile,
    ) -> Result<Receipt, ApiError> {
        let source_save = SourceSave {
            profile: self.profile,
            save_id: self.plan.save_id,
            destination: &self.plan.destination,
            fingerprint: &self.fingerprint,
        };
        let (project, original, model) = source_save.publish(tx, location, source).await?;
        let slice = SliceReceipt {
            job: self.job,
            metadata: ServerSlice {
                source: Some(SliceSource {
                    project,
                    file: original.file_id,
                    revision: original.revision_id,
                }),
                ..self.metadata
            },
        };
        let save = Save {
            project,
            profile: self.profile,
            source: Source::Slice(self.plan.save_id, &slice),
            source_url: None,
            parent: None,
            model,
            derivation: Some(Derivation::slice(original.revision_id)),
            lock_session: None,
            file: result,
        };
        let saved = save.publish_upload(tx).await?;
        let receipt = Receipt {
            project_id: project,
            entries: sqlx::types::Json(vec![
                SavedEntry::loose(original.revision_id, original, model),
                SavedEntry::loose(self.plan.save_id, saved, model),
            ]),
        };
        receipt
            .record(tx, self.profile, self.plan.save_id, &self.fingerprint)
            .await?;
        Ok(receipt)
    }
}

pub(super) struct SourceSave<'a> {
    pub(super) profile: Uuid,
    pub(super) save_id: Uuid,
    pub(super) destination: &'a Destination,
    pub(super) fingerprint: &'a [u8; 32],
}

impl SourceSave<'_> {
    pub(super) async fn publish(
        &self,
        tx: &mut Transaction<'_>,
        location: Uuid,
        source: &StagedFile,
    ) -> Result<(Uuid, Saved, Option<Uuid>), ApiError> {
        match self.destination {
            Destination::Existing { project_id } => {
                let id = *project_id;
                let save = Save {
                    project: id,
                    profile: self.profile,
                    source: Source::Upload(Uuid::new_v4()),
                    source_url: None,
                    parent: None,
                    model: None,
                    derivation: None,
                    lock_session: None,
                    file: source,
                };
                Ok((id, save.publish_upload(tx).await?, None))
            }
            Destination::New { title } => {
                let upload = Import {
                    mode: intake::Mode::Attributed,
                    method: "device",
                    import_id: self.save_id,
                    location_id: Some(location),
                    title: Some(title.trim().to_owned()),
                    source_url: None,
                    creator: None,
                    license: None,
                    file_name: source.original.file_name.clone(),
                    discovery: None,
                };
                let first = store::FirstFile {
                    upload,
                    embedded: source.embedded.clone(),
                    staged: source,
                    intent: Some(self.fingerprint),
                };
                let created = store::insert(tx, self.profile, first, location).await?;
                let saved = Saved {
                    file_id: created
                        .project
                        .file_id
                        .ok_or_else(|| ApiError::internal("identify device source"))?,
                    revision_id: created.revision_id,
                };
                credit::record(
                    tx,
                    saved.revision_id,
                    "device",
                    None,
                    source.embedded.as_ref(),
                )
                .await?;
                Ok((created.project.id, saved, Some(created.model_id)))
            }
        }
    }
}

impl DeviceSliceSaved {
    fn from_receipt(receipt: Receipt) -> Result<Self, ApiError> {
        let [original, result] = receipt.entries.0.as_slice() else {
            return Err(ApiError::internal("read paired save receipt"));
        };
        Ok(Self {
            project_id: receipt.project_id,
            source_revision_id: original.revision_id,
            revision_id: result.revision_id,
        })
    }
}
