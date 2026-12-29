//! Exact receipt identity is independent of the temporary result lifetime.

mod publish;

use std::{collections::HashSet, fs::File};

use axum::{extract::Multipart, http::StatusCode};
use prism3d_contracts::slicer_v2::publication::{
    DeviceBatch, DeviceDestination, Item, LibraryBatch, MAX_ITEMS, SavedBatch, SavedRevision,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{ServerSlice, SliceLibrary, device};
use crate::database::Transaction;
use crate::library::{
    ApiError, Lease, grouped::Receipt, original::StagedOriginal, store, with_codec,
};

// Sixteen names (up to 255 bytes each), IDs and JSON framing fit here.
const DEVICE_PLAN_BYTES: usize = 16 * 1024;

/// A validated intent, including the captured original for a device save.
pub struct PreparedSliceBatch {
    profile: Uuid,
    save_id: Uuid,
    fingerprint: [u8; 32],
    destination: DeviceDestination,
    items: Vec<Item>,
    upload: Option<(Lease, StagedOriginal)>,
}

/// A verified output selected by the trusted Slicer release. The adapter
/// keeps the temporary read lease alive through publication.
pub struct SliceBatchOutput {
    pub job: Uuid,
    pub metadata: ServerSlice,
    pub input: File,
}

impl PreparedSliceBatch {
    /// The exact private outputs required on a receipt miss.
    #[must_use]
    pub fn items(&self) -> &[Item] {
        &self.items
    }

    async fn replay(&self, tx: &mut Transaction<'_>) -> Result<Option<SavedBatch>, ApiError> {
        Receipt::replay(tx, self.profile, self.save_id, &self.fingerprint)
            .await?
            .map(|receipt| self.reply(receipt))
            .transpose()
    }

    fn reply(&self, receipt: Receipt) -> Result<SavedBatch, ApiError> {
        let invalid = || ApiError::internal("read exact slice batch receipt");
        let (source, results) = receipt.entries.0.split_first().ok_or_else(invalid)?;
        if results.len() != self.items.len() {
            return Err(invalid());
        }
        let revisions = self
            .items
            .iter()
            .zip(results)
            .map(|(item, saved)| {
                if item.plate.0 != saved.id {
                    return Err(invalid());
                }
                Ok(SavedRevision {
                    job: item.job,
                    plate: item.plate,
                    revision_id: saved.revision_id,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(SavedBatch {
            project_id: receipt.project_id,
            source_revision_id: source.revision_id,
            revisions,
        })
    }
}

impl SliceLibrary {
    /// Parse a Library batch without reading any temporary job bytes.
    /// # Errors
    /// Refuses an empty, oversized or repeated selection.
    pub fn prepare_batch(
        profile: Uuid,
        plan: LibraryBatch,
    ) -> Result<PreparedSliceBatch, StatusCode> {
        check_items(&plan.items).map_err(|error| error.0)?;
        let fingerprint =
            fingerprint(&("library-slice-batch:v1", &plan)).map_err(|error| error.0)?;
        Ok(PreparedSliceBatch {
            profile,
            save_id: plan.save_id,
            fingerprint,
            destination: DeviceDestination::Existing {
                project_id: plan.destination,
            },
            items: plan.items,
            upload: None,
        })
    }

    /// Spool one original and bind its exact filename and bytes to the device intent.
    /// # Errors
    /// Refuses invalid or excessive multipart content.
    pub async fn prepare_device_batch(
        &self,
        profile: Uuid,
        body: Multipart,
    ) -> Result<PreparedSliceBatch, StatusCode> {
        self.capture_batch(profile, body)
            .await
            .map_err(|error| error.0)
    }

    async fn capture_batch(
        &self,
        profile: Uuid,
        body: Multipart,
    ) -> Result<PreparedSliceBatch, ApiError> {
        let lease = self.0.begin_transfer()?;
        let (plan, filename, file): (DeviceBatch, _, _) =
            device::receive(body, DEVICE_PLAN_BYTES).await?;
        let items = plan.items.into_iter().map(Item::from).collect::<Vec<_>>();
        check_items(&items)?;
        let original = with_codec(lease.clone(), move || {
            StagedOriginal::capture(file, filename)
        })
        .await?;
        let fingerprint = fingerprint(&(
            "device-slice-batch:v1",
            &plan.destination,
            &items,
            &original.original,
        ))?;
        Ok(PreparedSliceBatch {
            profile,
            save_id: plan.save_id,
            fingerprint,
            destination: plan.destination,
            items,
            upload: Some((lease, original)),
        })
    }

    /// Resolve the exact durable receipt, even if its private jobs have expired.
    /// # Errors
    /// Refuses a key already used by the profile for another intent.
    pub async fn replay_batch(
        &self,
        batch: &PreparedSliceBatch,
    ) -> Result<Option<SavedBatch>, StatusCode> {
        self.read_batch(batch).await.map_err(|error| error.0)
    }

    async fn read_batch(&self, batch: &PreparedSliceBatch) -> Result<Option<SavedBatch>, ApiError> {
        let mut tx = store::snapshot(&self.0.pool).await?;
        let saved = batch.replay(&mut tx).await?;
        tx.commit().await?;
        Ok(saved)
    }
}

fn fingerprint(value: &impl serde::Serialize) -> Result<[u8; 32], ApiError> {
    let encoded =
        serde_json::to_vec(value).map_err(ApiError::internal_cause("encode slice batch intent"))?;
    Ok(Sha256::digest(encoded).into())
}

fn check_items(items: &[Item]) -> Result<(), ApiError> {
    let mut outputs = HashSet::new();
    let mut numbers = HashSet::new();
    if !(1..=MAX_ITEMS).contains(&items.len())
        || items
            .iter()
            .any(|item| !outputs.insert((item.job, item.plate)) || !numbers.insert(item.number))
    {
        return Err(ApiError::invalid(
            "Choose 1 to 16 distinct completed plates.",
        ));
    }
    Ok(())
}
