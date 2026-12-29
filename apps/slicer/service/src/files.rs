//! Only Slicer's owner port sees Storage IDs. Neither a browser nor a tool
//! has a generic Storage capability.

use crate::{
    Error, Jobs,
    model::{
        Checksum, Job, JobId, OUTPUT_BYTES, PlateStatus, Request, RevisionId, Source, State, Upload,
    },
    ports::{Batch, DeviceSaved, Hold, Save, Scope, Selection},
};
use axum::extract::Multipart;
use prism3d_contracts::{
    host::identity_v1::Caller,
    slicer_v2::{Failure, Output, PlateId, Read, Stream, Summary, publication::SavedBatch},
    storage::{
        objects_v1::{
            ByteStream, Content, ObjectId, ObjectRef, Operation, OwnerGrant, StorageError,
        },
        temporary_v1::{Pending, Reader, TemporaryArea},
    },
};
use std::{path::Path, sync::Arc};

/// The release binds these together after verifying the installation history.
pub struct Temporary {
    pub area: Arc<dyn TemporaryArea>,
    pub grant: OwnerGrant,
}

/// Only Storage can issue a verified read lease. The Linux adapter must
/// move this entire handle into the launcher, never copy its path and drop it.
pub struct VerifiedInput(pub(crate) Box<dyn Reader>);

impl Stream for VerifiedInput {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Read<'a> {
        Box::pin(async move { self.0.read(buffer).await.or(Err(Failure::InvalidInput)) })
    }
}

impl AsRef<Path> for VerifiedInput {
    fn as_ref(&self) -> &Path {
        self.0.path()
    }
}

/// A checked result, distinct from an engine's untrusted output stream.
pub struct Download {
    pub summary: Summary,
    pub size: u64,
    pub checksum: Checksum,
    pub stream: Box<dyn Reader>,
}

pub(crate) struct Staged {
    pub plate: PlateStatus,
    pub file: Box<dyn Pending>,
}

pub(crate) struct Generated {
    pub summary: Summary,
    pub file: Box<dyn Pending>,
}

pub(crate) fn reference(object: ObjectId, bytes: u64, checksum: Checksum) -> ObjectRef {
    ObjectRef {
        object,
        content: Content {
            bytes,
            sha256: checksum.0,
        },
    }
}

impl From<StorageError> for Error {
    fn from(error: StorageError) -> Self {
        match error {
            StorageError::Capacity => Self::Space,
            StorageError::Missing => Self::Missing,
            StorageError::Unverified => Self::Integrity,
            _ => Self::Dependency,
        }
    }
}

struct Produced {
    source: Box<dyn Stream>,
    failure: Option<Failure>,
}

impl ByteStream for Produced {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            self.source.read(buffer).await.map_err(|failure| {
                self.failure = Some(failure);
                StorageError::Unverified
            })
        })
    }
}

impl Jobs {
    /// Accept the entire snapshot atomically. An identical submission after a
    /// lost response resolves the existing attempt, even if defaults changed.
    /// # Errors
    /// Refuses changed intent, a full queue or an unsupported engine.
    pub async fn submit(
        &self,
        caller: &Caller,
        request: Request,
        uploads: Vec<Upload>,
    ) -> Result<Job, Error> {
        let _permit = self.upload.try_acquire().or(Err(Error::Busy))?;
        let plates = uploads
            .iter()
            .map(|u| {
                PlateStatus::describe(
                    u.plate,
                    u.encoding,
                    u.settings
                        .clone()
                        .unwrap_or_else(|| request.settings.clone()),
                    u.input_bytes,
                    u.checksum,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.preflight(caller, &request, &plates).await?;
        let mut staged = Vec::new();
        for (plate, mut upload) in plates.into_iter().zip(uploads) {
            staged.push(self.stage(plate, upload.stream.as_mut()).await?);
        }
        self.accept(caller, request, staged).await
    }

    pub(crate) async fn stage(
        &self,
        plate: PlateStatus,
        stream: &mut dyn ByteStream,
    ) -> Result<Staged, Error> {
        let file = self
            .files
            .stage(plate.input_bytes, Some(plate.checksum.0), stream)
            .await
            .map_err(|error| {
                if error == StorageError::Unverified {
                    Error::Invalid
                } else {
                    error.into()
                }
            })?;
        Ok(Staged { plate, file })
    }

    pub(crate) async fn receive(&self, output: Output) -> Result<Generated, Failure> {
        if output.size == 0 {
            return Err(Failure::InvalidOutput);
        }
        if output.size > OUTPUT_BYTES {
            return Err(Failure::Limit);
        }
        let mut stream = Produced {
            source: output.stream,
            failure: None,
        };
        let file = self
            .files
            .stage(output.size, None, &mut stream)
            .await
            .map_err(|error| {
                stream.failure.unwrap_or(match error {
                    StorageError::Capacity => Failure::DiskFull,
                    StorageError::Unverified => Failure::InvalidOutput,
                    _ => Failure::Stopped,
                })
            })?;
        Ok(Generated {
            summary: output.summary,
            file,
        })
    }

    pub(crate) async fn output(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
    ) -> Result<(Hold, Job, Download), Error> {
        let (hold, request) = self.owner(caller, id, false).await?;
        let _gate = self.gate.lock().await;
        let mut record = self.current(id).await?;
        if record.owner != hold.owner || record.job.request != request {
            return Err(Error::Missing);
        }
        let State::Sliced(file) = &record.job.plate(plate)?.state else {
            return Err(Error::Missing);
        };
        let object = self.store.object(id, plate, "output_id").await?;
        drop(_gate);
        let stream = self
            .files
            .open(reference(object, file.size, file.checksum))
            .await?;
        let output = Download {
            summary: file.summary.clone(),
            checksum: file.checksum,
            size: file.size,
            stream,
        };
        Ok((hold, record.job, output))
    }

    /// Download only this submitter's complete, verified result.
    /// # Errors
    /// Refuses missing access, expired jobs or damaged bytes.
    pub async fn download(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
    ) -> Result<Download, Error> {
        Ok(self.output(caller, id, plate).await?.2)
    }

    /// Explicitly save through Projects, independently of the temporary copy.
    /// # Errors
    /// Requires both exact result access and current destination write access.
    pub async fn save(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
        save: Save,
    ) -> Result<RevisionId, Error> {
        let (hold, job, output) = self.output(caller, id, plate).await?;
        if !matches!(job.request.source, Source::Library { .. }) {
            return Err(Error::Invalid);
        }
        self.access.save(&hold, &job, plate, output, save).await
    }

    pub(crate) async fn save_device(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
        upload: Multipart,
    ) -> Result<DeviceSaved, Error> {
        let (hold, job, output) = self.output(caller, id, plate).await?;
        if !matches!(job.request.source, Source::Device(_)) {
            return Err(Error::Invalid);
        }
        self.access
            .save_device(&hold, &job, plate, output, upload)
            .await
    }

    pub(crate) async fn save_batch(
        &self,
        caller: &Caller,
        intent: Batch,
    ) -> Result<SavedBatch, Error> {
        let hold = self.hold(caller, Scope::Publish).await?;
        let selection = Selection {
            jobs: self,
            caller,
            hold,
        };
        self.access.save_batch(selection, intent).await
    }
}
