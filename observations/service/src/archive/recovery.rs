//! Terminal decisions are exclusive maintenance, not automatic responses to
//! a timeout. Never reuse or reset a Storage write whose I/O may still run.

use std::collections::BTreeMap;

use prism3d_contracts::storage::objects_v1::{
    ManagedObjects, OwnerGrant, StorageError, WriteRequest, WriteStatus,
};
use uuid::Uuid;

use super::{ArchiveError, Chunk, Frame, Plan};
use crate::Observations;

pub(crate) struct Prepared {
    pub plan: Plan,
    pub attempts: BTreeMap<u32, u32>,
}

impl Prepared {
    pub(super) fn request(&self, frame: Frame) -> WriteRequest {
        let attempt = self.attempts.get(&frame.key.ordinal).copied().unwrap_or(0);
        frame.request(self.plan.location, attempt)
    }

    pub(super) fn for_chunk(&self, chunk: &Chunk) -> Result<WriteRequest, ArchiveError> {
        let index = usize::try_from(chunk.key.ordinal)?;
        let frame = chunk.frame();
        if self.plan.frames.get(index) != Some(&frame) {
            return Err(ArchiveError::Conflict);
        }
        Ok(self.request(frame))
    }
}

impl Observations {
    /// Resume an exact frame after a lost stage. Use only under exclusive
    /// deployment custody after draining the previous writer. Ordinary
    /// `stage` retries never authorize another allocation.
    ///
    /// # Errors
    /// A replacement requires a durable Storage abandonment fence and its
    /// own capacity. An unresolved candidate remains charged to Storage.
    pub async fn recover_archive_stage(
        &mut self,
        storage: &dyn ManagedObjects,
        grant: &OwnerGrant,
        chunk: &Chunk,
    ) -> Result<(), ArchiveError> {
        let id = chunk.key.archive;
        let saved = self.store.prepared(id).await?;
        let request = saved.for_chunk(chunk)?;
        match storage.write_status(grant, request.id).await {
            Err(StorageError::Uncertain) => {
                // This can race a late completion, never a successful
                // publication: abandon refuses an already published write.
                storage.abandon(grant, request.id).await?;
            }
            Ok(WriteStatus::Abandoned) => {
                // Interrupted after the fence but before advancing our journal.
            }
            Ok(
                WriteStatus::Reserved
                | WriteStatus::Staged
                | WriteStatus::Verified
                | WriteStatus::Published(_),
            )
            | Err(StorageError::Missing) => {
                return self.archives(storage, grant).stage(chunk).await;
            }
            Err(error) => return Err(error.into()),
        }
        self.store
            .replace_attempt(chunk.key, saved.attempts)
            .await?;
        self.archives(storage, grant).stage(chunk).await
    }

    /// Permanently close an unfinished selection. Drain writers under
    /// exclusive deployment custody first: a never-reserved ID must not
    /// race a new reservation. Retry the same archive after interruption.
    ///
    /// # Errors
    /// A linked archive must use expiry. Failed settlements leave the plan
    /// closed; they never authorize deleting bytes or refunding quota.
    pub async fn discard_archive(
        &mut self,
        storage: &dyn ManagedObjects,
        grant: &OwnerGrant,
        id: Uuid,
    ) -> Result<(), ArchiveError> {
        let saved = self.store.discard_archive(id).await?;
        let archives = self.archives(storage, grant);
        for &frame in &saved.plan.frames {
            let write = saved.request(frame).id;
            match storage.write_status(grant, write).await {
                Ok(WriteStatus::Published(reference)) if reference.content == frame.content => {
                    archives.release(reference).await?;
                }
                Ok(WriteStatus::Published(_)) => return Err(ArchiveError::Conflict),
                Ok(WriteStatus::Abandoned) | Err(StorageError::Missing) => {}
                Ok(WriteStatus::Reserved | WriteStatus::Staged | WriteStatus::Verified)
                | Err(StorageError::Uncertain) => storage.abandon(grant, write).await?,
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }
}
