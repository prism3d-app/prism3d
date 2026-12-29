use std::collections::HashSet;

use axum::http::StatusCode;
use prism3d_contracts::slicer_v2::publication::{DeviceDestination, Item, SavedBatch};
use sea_query::{Expr, ExprTrait};
use sqlx::types::Json;
use uuid::Uuid;

use super::{PreparedSliceBatch, SliceBatchOutput};
use crate::database::{Transaction, query_tx};
use crate::library::files::slices::{
    ServerSlice, SliceLibrary, SliceReceipt, SliceSource, device, stage_output,
};
use crate::library::files::{Derivation, Save, Saved, Source};
use crate::library::grouped::{self, Receipt, SavedEntry};
use crate::library::original::StagedFile;
use crate::library::{ApiError, Lease, Library, cleanup, settings, store, with_codec, working};

struct Staged {
    original: Option<StagedFile>,
    outputs: Vec<ResultFile>,
    source: Option<SliceSource>,
}

struct ResultFile {
    slice: SliceReceipt,
    file: StagedFile,
}

struct Destination {
    project: Uuid,
    source: SliceSource,
    model: Option<Uuid>,
}

impl SliceLibrary {
    /// Publish all selected revisions and their receipt in one Projects commit.
    /// # Errors
    /// Refuses invalid bytes, inconsistent source, unauthorized parents or a changed writer.
    pub async fn save_batch(
        &self,
        batch: PreparedSliceBatch,
        outputs: Vec<SliceBatchOutput>,
    ) -> Result<SavedBatch, StatusCode> {
        batch
            .commit(&self.0, outputs)
            .await
            .map_err(|error| error.0)
    }
}

impl PreparedSliceBatch {
    async fn stage(
        &mut self,
        state: &Library,
        outputs: Vec<SliceBatchOutput>,
    ) -> Result<(Lease, Staged), ApiError> {
        let source = outputs.first().and_then(|output| output.metadata.source);
        if outputs.len() != self.items.len() || source.is_some() == self.upload.is_some() {
            return Err(ApiError::invalid("Choose results from one exact source."));
        }
        let (lease, original) = self.stage_original(state).await?;
        let mut staged = Vec::with_capacity(outputs.len());
        for (item, output) in self.items.iter().zip(outputs) {
            let SliceBatchOutput {
                job,
                mut metadata,
                input,
            } = output;
            if job != item.job || metadata.plate != item.plate || metadata.source != source {
                return Err(ApiError::invalid("Choose results from one exact source."));
            }
            metadata.number = Some(item.number);
            let file = stage_output(state, &lease, &item.name, &metadata, input).await?;
            staged.push(ResultFile {
                slice: SliceReceipt { job, metadata },
                file,
            });
        }
        Ok((
            lease,
            Staged {
                original,
                outputs: staged,
                source,
            },
        ))
    }

    async fn stage_original(
        &mut self,
        state: &Library,
    ) -> Result<(Lease, Option<StagedFile>), ApiError> {
        let Some((lease, original)) = self.upload.take() else {
            return Ok((state.begin_transfer()?, None));
        };
        let limits = state.limits;
        let file = with_codec(lease.clone(), move || original.validate(limits)).await?;
        Ok((lease, Some(file)))
    }

    async fn commit(
        mut self,
        state: &Library,
        outputs: Vec<SliceBatchOutput>,
    ) -> Result<SavedBatch, ApiError> {
        let receipt_guard = state
            .pool
            .slice_publication(self.profile, self.save_id)
            .await;
        let mut tx = state.pool.begin().await?;
        device::lock_receipt(&mut tx, self.profile, self.save_id).await?;
        if let Some(saved) = self.replay(&mut tx).await? {
            return Ok(saved);
        }
        let (location, revision) = device::binding(&mut tx, &self.destination).await?;
        settings::reserve(&mut tx, location).await?;
        let backend = settings::backend(&mut tx, state, location).await?;
        let (lease, staged) = tx.during_io(Box::pin(self.stage(state, outputs))).await?;
        self.check_targets(&mut tx, &staged).await?;
        let files: Vec<_> = staged
            .original
            .iter()
            .chain(staged.outputs.iter().map(|output| &output.file))
            .collect();
        let leftovers = tx
            .during_io(Box::pin(async {
                let leftovers =
                    cleanup::expect(&state.pool, location, files.iter().copied()).await?;
                grouped::store_group(
                    &files,
                    |file| file.storage_deadline(&backend),
                    |file| file.store(&backend, &lease),
                )
                .await?;
                Ok::<_, ApiError>(leftovers)
            }))
            .await;
        let current = self.lock_writer(&mut tx, staged.source).await?;
        if let Some(saved) = self.replay(&mut tx).await? {
            return Ok(saved);
        }
        if current != revision.map(|revision| (location, revision)) {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "The project moved. Reload it and try again.",
            ));
        }
        cleanup::stored(&mut tx, leftovers?).await?;
        self.check_targets(&mut tx, &staged).await?;
        let receipt = self.publish(&mut tx, location, staged).await?;
        backend.confirm_binding().await?;
        let saved = self.reply(receipt)?;
        working::mark(state, &mut tx, saved.project_id).await?;
        tx.commit().await?;
        drop(receipt_guard);
        working::refresh_committed(state, saved.project_id, Some(lease), None).await;
        Ok(saved)
    }

    async fn lock_writer(
        &self,
        tx: &mut Transaction<'_>,
        source: Option<SliceSource>,
    ) -> Result<Option<(Uuid, Uuid)>, ApiError> {
        // Cross-project saves and copies take project locks in ID order.
        if let (Some(source), DeviceDestination::Existing { project_id }) =
            (source, &self.destination)
            && source.project != *project_id
        {
            let (first, second) = if source.project < *project_id {
                (source.project, *project_id)
            } else {
                (*project_id, source.project)
            };
            let a = store::writer_location(&mut *tx, first, true).await?;
            let b = store::writer_location(&mut *tx, second, true).await?;
            settings::lock(tx).await?;
            return Ok(Some(if *project_id == first { a } else { b }));
        }
        device::lock_writer(tx, &self.destination).await
    }

    async fn check_targets(
        &self,
        tx: &mut Transaction<'_>,
        staged: &Staged,
    ) -> Result<(), ApiError> {
        let Some(source) = staged.source else {
            return Ok(());
        };
        source.require_model(tx).await?;
        let DeviceDestination::Existing { project_id } = self.destination else {
            return Err(ApiError::internal("identify slice batch writer"));
        };
        let destination = Destination {
            project: project_id,
            source,
            model: None,
        };
        let mut updated = HashSet::new();
        for (item, output) in self.items.iter().zip(&staged.outputs) {
            let Some(parent) = item.parent_revision_id else {
                continue;
            };
            source
                .require_slice_parent(tx, project_id, parent, &output.slice.metadata)
                .await?;
            let save = self.save(&destination, item, output, self.save_id);
            if let Some(file) = save.check_targets(tx).await?
                && !updated.insert(file)
            {
                return Err(ApiError::invalid("Choose only one update per sliced file."));
            }
        }
        Ok(())
    }

    fn save<'a>(
        &self,
        dest: &Destination,
        item: &Item,
        output: &'a ResultFile,
        id: Uuid,
    ) -> Save<'a> {
        Save {
            project: dest.project,
            profile: self.profile,
            source: Source::Slice(id, &output.slice),
            source_url: None,
            parent: item.parent_revision_id,
            model: dest.model,
            derivation: (dest.source.project == dest.project)
                .then(|| Derivation::slice(dest.source.revision)),
            lock_session: None,
            file: &output.file,
        }
    }

    async fn destination(
        &self,
        tx: &mut Transaction<'_>,
        location: Uuid,
        staged: &Staged,
    ) -> Result<Destination, ApiError> {
        if let Some(file) = &staged.original {
            let source_save = device::SourceSave {
                profile: self.profile,
                save_id: self.save_id,
                destination: &self.destination,
                fingerprint: &self.fingerprint,
            };
            let (project, source, model) = source_save.publish(tx, location, file).await?;
            return Ok(Destination {
                project,
                model,
                source: SliceSource {
                    project,
                    file: source.file_id,
                    revision: source.revision_id,
                },
            });
        }
        match (&self.destination, staged.source) {
            (DeviceDestination::Existing { project_id }, Some(source)) => Ok(Destination {
                project: *project_id,
                source,
                model: None,
            }),
            _ => Err(ApiError::internal("identify slice batch source")),
        }
    }

    async fn publish(
        &self,
        tx: &mut Transaction<'_>,
        location: Uuid,
        staged: Staged,
    ) -> Result<Receipt, ApiError> {
        let dest = self.destination(tx, location, &staged).await?;
        let original = Saved {
            file_id: dest.source.file,
            revision_id: dest.source.revision,
        };
        let mut entries = vec![SavedEntry::loose(
            original.revision_id,
            original,
            dest.model,
        )];
        for (index, (item, mut output)) in self.items.iter().zip(staged.outputs).enumerate() {
            output.slice.metadata.source = Some(dest.source);
            // Reserve the public key in the ordinary save namespace too, as the
            // paired device save does. Only the group owns replay for later entries.
            let id = if index == 0 {
                self.save_id
            } else {
                Uuid::new_v4()
            };
            let saved = self
                .save(&dest, item, &output, id)
                .publish_upload(tx)
                .await?;
            entries.push(SavedEntry::loose(item.plate.0, saved, dest.model));
        }
        let receipt = Receipt {
            project_id: dest.project,
            entries: Json(entries),
        };
        receipt
            .record(tx, self.profile, self.save_id, &self.fingerprint)
            .await?;
        Ok(receipt)
    }
}

impl SliceSource {
    async fn require_model(self, tx: &mut Transaction<'_>) -> Result<(), ApiError> {
        let query = store::revision_selection(self.project, self.revision)
            .column(("f", "kind"))
            .and_where(Expr::col(("f", "id")).eq(self.file))
            .take();
        let kind: Option<String> = query_tx!(tx, query, query_scalar_with, fetch_optional)?;
        match kind.as_deref() {
            Some("source" | "exchange" | "mesh" | "print") => Ok(()),
            Some(_) => Err(ApiError::invalid(
                "Choose a model source, not a sliced file.",
            )),
            None => Err(ApiError::not_found()),
        }
    }

    async fn require_slice_parent(
        self,
        tx: &mut Transaction<'_>,
        project: Uuid,
        parent: Uuid,
        output: &ServerSlice,
    ) -> Result<(), ApiError> {
        if project != self.project {
            return Err(ApiError::invalid("Save a re-slice to the source project."));
        }
        let query = store::revision_selection(project, parent)
            .column(("r", "server_slice"))
            .and_where(Expr::col(("f", "kind")).eq("sliced"))
            .and_where(Expr::col(("r", "server_slice")).is_not_null())
            .take();
        let recipe: Option<Json<ServerSlice>> =
            query_tx!(tx, query, query_scalar_with, fetch_optional)?;
        if !recipe.is_some_and(|prior| prior.matches_input(output)) {
            return Err(ApiError::invalid(
                "Choose a sliced revision of the same exact input plate.",
            ));
        }
        Ok(())
    }
}
