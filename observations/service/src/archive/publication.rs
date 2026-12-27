//! A verified Storage write is not an archive until the owner links every
//! frame. No session row is ever built by listing a Storage location.

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    observations::measurements_v1::Observation,
    storage::objects_v1::{
        ByteRange, ByteStream, ManagedObjects, ObjectRef, Operation, OwnerGrant, ReleaseRequest,
        StorageError, WriteStatus,
    },
};
use uuid::Uuid;

use super::{Chunk, ChunkError, Expiry, Frame, MAX_BYTES, Plan, Session, placement::MAX_HELD};
use crate::{Observations, store::Failure};

/// Finalized owner record. A finalized archive can still have coverage gaps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Published {
    pub plan: Plan,
    pub objects: Vec<ObjectRef>,
}

/// Typed refusal of an archive operation. Never turn an unavailable read
/// into missing evidence or permission to create a replacement.
#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error("invalid archive inventory or session identity")]
    Invalid,
    #[error("archive request conflicts with the owner journal")]
    Conflict,
    #[error("archive has not been finalized")]
    Pending,
    #[error("archive has expired")]
    Expired,
    #[error("archive installation history diverged")]
    Diverged,
    #[error("archive size or ordinal exceeds the platform limit")]
    OutOfRange(#[from] std::num::TryFromIntError),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Metadata(#[from] serde_json::Error),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Chunk(#[from] ChunkError),
    #[error("archive decoder stopped")]
    Decoder(#[from] tokio::task::JoinError),
}

impl From<Failure> for ArchiveError {
    fn from(value: Failure) -> Self {
        match value {
            Failure::Database(error) => Self::Database(error),
            Failure::Diverged => Self::Diverged,
        }
    }
}

/// Trusted background port. Do not delegate it to a producer or an end user.
pub struct Archives<'a> {
    pub(super) owner: &'a Observations,
    storage: &'a dyn ManagedObjects,
    grant: &'a OwnerGrant,
}

impl Observations {
    /// Bind this installation's Observations Storage namespace. The release
    /// holds its writer guard through publication, recovery and expiry.
    pub fn archives<'a>(
        &'a self,
        storage: &'a dyn ManagedObjects,
        grant: &'a OwnerGrant,
    ) -> Archives<'a> {
        Archives {
            owner: self,
            storage,
            grant,
        }
    }
}

struct Source<'a>(&'a [u8]);

impl ByteStream for Source<'_> {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            let len = self.0.len().min(buffer.len());
            let (bytes, rest) = self.0.split_at(len);
            buffer[..len].copy_from_slice(bytes);
            self.0 = rest;
            Ok(len)
        })
    }
}

impl Archives<'_> {
    /// Journal the immutable selection before any byte transfer.
    ///
    /// # Errors
    /// Rejects mismatched identities, incomplete ordinals and conflicting retries.
    pub async fn prepare(&self, plan: &Plan) -> Result<(), ArchiveError> {
        self.owner.store.prepare_archive(plan).await
    }

    /// Recover the original archive ID and expectations from a verified
    /// domain session, including an interrupted intent. Not proof of publication.
    ///
    /// # Errors
    /// Rejects changed session evidence, expired links and unreadable metadata.
    pub async fn selection(&self, session: Session) -> Result<Option<Plan>, ArchiveError> {
        self.owner.store.selection(session).await
    }

    /// Resume one exact frame. An identical reservation reconciles a lost
    /// response; a verified or published candidate is never staged again.
    ///
    /// # Errors
    /// Rejects changed evidence, an unknown session or a refused Storage write.
    pub async fn stage(&self, chunk: &Chunk) -> Result<(), ArchiveError> {
        let saved = self.owner.store.prepared(chunk.key.archive).await?;
        let request = saved.for_chunk(chunk)?;
        match self.storage.reserve(self.grant, request).await? {
            WriteStatus::Reserved => {
                self.storage
                    .stage(self.grant, request.id, &mut Source(chunk.bytes()))
                    .await?;
            }
            WriteStatus::Staged => {}
            WriteStatus::Verified | WriteStatus::Published(_) => return Ok(()),
            WriteStatus::Abandoned => return Err(ArchiveError::Conflict),
        }
        self.storage.verify(self.grant, request.id).await?;
        Ok(())
    }

    /// Reconcile every publication and reopen it before a single owner
    /// commit. A retry after restart needs no original bytes for verified frames.
    ///
    /// # Errors
    /// Any missing, unpublished or unreadable frame prevents a new link.
    pub async fn finalize(&self, id: Uuid) -> Result<Published, ArchiveError> {
        let saved = self.owner.store.prepared(id).await?;
        let mut objects = Vec::with_capacity(saved.plan.frames.len());
        for &frame in &saved.plan.frames {
            let write = saved.request(frame).id;
            let reference = match self.storage.write_status(self.grant, write).await? {
                WriteStatus::Published(reference) => reference,
                WriteStatus::Verified => self.storage.publish(self.grant, write).await?,
                WriteStatus::Reserved | WriteStatus::Staged => return Err(ArchiveError::Pending),
                WriteStatus::Abandoned => return Err(ArchiveError::Conflict),
            };
            self.reopen(frame, reference, MAX_BYTES).await?;
            objects.push(reference);
        }
        let verified = Published {
            plan: saved.plan,
            objects,
        };
        self.owner
            .store
            .link_archive(&verified, &saved.attempts)
            .await?;
        Ok(verified)
    }

    /// Look up a live record for trusted owner work, never by location.
    ///
    /// # Errors
    /// No pending, expired or inconsistent record can supply an inventory.
    pub async fn published(&self, id: Uuid) -> Result<Published, ArchiveError> {
        self.owner.store.published(id).await
    }

    /// Reopen one committed frame using the owner's current reference.
    /// This is not an authorization port for browser reads.
    ///
    /// # Errors
    /// Fails closed on an unavailable archive, bad ordinal or changed bytes.
    pub async fn read(&self, id: Uuid, ordinal: u32) -> Result<Vec<Observation>, ArchiveError> {
        let published = self.published(id).await?;
        let index = usize::try_from(ordinal)?;
        let (frame, reference) = published
            .plan
            .frames
            .get(index)
            .zip(published.objects.get(index))
            .ok_or(ArchiveError::Invalid)?;
        self.reopen(*frame, *reference, MAX_BYTES)
            .await
            .map(|(rows, _)| rows)
    }

    pub(super) async fn reopen(
        &self,
        frame: Frame,
        reference: ObjectRef,
        decode_limit: usize,
    ) -> Result<(Vec<Observation>, usize), ArchiveError> {
        if reference.content != frame.content {
            return Err(ChunkError::Unverified.into());
        }
        let range = ByteRange {
            offset: 0,
            length: frame.content.bytes,
        };
        let mut reader = self
            .storage
            .open_range(self.grant, reference, range)
            .await?;
        let size = usize::try_from(range.length)?;
        let mut bytes = vec![0; size];
        let mut remaining = bytes.as_mut_slice();
        while !remaining.is_empty() {
            let count = reader.read(remaining).await?;
            if count == 0 || count > remaining.len() {
                return Err(ChunkError::Unverified.into());
            }
            remaining = &mut remaining[count..];
        }
        if reader.read(&mut [0]).await? != 0 {
            return Err(ChunkError::Unverified.into());
        }
        Ok(tokio::task::spawn_blocking(move || {
            Chunk::decode_bounded(frame.key, frame.content, &bytes, decode_limit)
        })
        .await??)
    }

    /// Unlink first. The tombstone retains every exact release request,
    /// including after a lost response midway through the list.
    ///
    /// # Errors
    /// Refuses an uncommitted selection. Retry Storage errors with the same ID.
    pub async fn expire(&self, id: Uuid) -> Result<(), ArchiveError> {
        self.expire_one(Expiry::Explicit(id)).await.map(|_| ())
    }

    /// Process one finalized archive due at or before a trusted UTC cutoff.
    /// Skip archives held for placement. `None` means no new expiry is
    /// available at this snapshot. Reserve a separate maintenance
    /// slot for `retry_release` even while new deadlines keep arriving.
    ///
    /// # Errors
    /// Stop on failed verification or Storage errors. A committed unlink
    /// remains discoverable until every release has been acknowledged.
    pub async fn expire_due(&self, now: DateTime<Utc>) -> Result<Option<Uuid>, ArchiveError> {
        self.expire_one(Expiry::Due(now)).await
    }

    /// Resume one unconfirmed release in durable queue order. Never unlink
    /// a live archive. `None` means no release was outstanding at lookup.
    ///
    /// # Errors
    /// A failed release remains queued. Back off independently of new expiry.
    pub async fn retry_release(&self) -> Result<Option<Uuid>, ArchiveError> {
        self.expire_one(Expiry::Retry).await
    }

    async fn expire_one(&self, work: Expiry) -> Result<Option<Uuid>, ArchiveError> {
        // With a free slot at most MAX_HELD - 1 candidates can be busy.
        let candidates = self.owner.store.expiry_candidates(work, MAX_HELD).await?;
        let Some(hold) = self.owner.placements.maintenance(candidates)? else {
            return match work {
                Expiry::Explicit(_) => Err(ArchiveError::Conflict),
                Expiry::Due(_) | Expiry::Retry => Ok(None),
            };
        };
        let id = hold.id;
        let release = self.owner.store.unlink_archive(id, work).await?;
        // The committed tombstone now refuses every move, even during release I/O.
        drop(hold);
        if let Some(published) = release {
            for reference in published.objects {
                self.release(reference).await?;
            }
            self.owner.store.confirm_release(id).await?;
        }
        Ok(Some(id))
    }

    pub(super) async fn release(&self, reference: ObjectRef) -> Result<(), ArchiveError> {
        let request = ReleaseRequest {
            id: Uuid::from(reference.object).into(),
            reference,
        };
        self.storage.release(self.grant, request).await?;
        Ok(())
    }
}
