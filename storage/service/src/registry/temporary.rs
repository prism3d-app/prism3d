//! Disposable local objects. A committed owner inventory is the only source
//! of retention decisions. No retained object or S3 write enters this area.

mod disk;

use prism3d_contracts::storage::{
    objects_v1::{
        ByteStream, Content, LocationId, ObjectId, ObjectRef, Operation, OwnerAccess, OwnerGrant,
        StorageError,
    },
    temporary_v1::{Files, Mount, Pending, Reader, TemporaryArea},
};
use std::{
    fs::File,
    io::Seek,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

use super::{LocalRegistry, destination_error, root, writes::file};
use crate::{RootMarkerId, open_verified_root, regular_file};
use disk::{Candidate, Directory};

// Separate from the registry's database headroom. A temporary transfer
// must still leave space for an ordinary Library import.
const LIBRARY_RESERVE: u64 = 512 * 1024 * 1024;

struct Area {
    registry: Arc<LocalRegistry>,
    access: OwnerAccess,
    location: LocationId,
    path: PathBuf,
    budget: u64,
}

impl LocalRegistry {
    /// Bind a deployment-supplied private directory alongside (not inside)
    /// the local Library. No directory is touched until the owner is verified.
    #[must_use]
    pub fn temporary(
        self: &Arc<Self>,
        access: OwnerAccess,
        location: LocationId,
        path: PathBuf,
        budget: u64,
    ) -> Arc<dyn TemporaryArea> {
        Arc::new(Area {
            registry: self.clone(),
            access,
            location,
            path,
            budget,
        })
    }
}

impl TemporaryArea for Area {
    fn mount<'a>(
        &'a self,
        grant: &'a OwnerGrant,
        history: Uuid,
        mode: Mount,
    ) -> Operation<'a, Arc<dyn Files>> {
        Box::pin(async move {
            let owner = Uuid::from(self.access.authorize(grant)?);
            let marker = RootMarkerId(Uuid::new_v5(&owner, history.as_bytes()));
            let library = self
                .registry
                .open(self.location)
                .await
                .map_err(destination_error)?;
            let path = self.path.clone();
            if self
                .registry
                .roots
                .values()
                .any(|other| path.starts_with(other) || other.starts_with(&path))
            {
                return Err(StorageError::WrongRoot);
            }
            if mode.initialize_empty() {
                root::initialize(path.clone(), marker)
                    .await
                    .map_err(destination_error)?;
            }
            let directory = file::blocking(move || Directory::open(path, marker, &library)).await?;
            Ok(Arc::new(LocalFiles {
                registry: self.registry.clone(),
                directory: Arc::new(directory),
                location: self.location,
                budget: self.budget,
            }) as Arc<dyn Files>)
        })
    }
}

struct LocalFiles {
    registry: Arc<LocalRegistry>,
    directory: Arc<Directory>,
    location: LocationId,
    budget: u64,
}

impl LocalFiles {
    async fn allocate(&self, size: u64) -> Result<Candidate, StorageError> {
        if size == 0 || size > self.budget {
            return Err(StorageError::Capacity);
        }
        let sample = self
            .registry
            .budget(self.location, size)
            .await?
            .local
            .ok_or(StorageError::WrongRoot)?;
        let available = u64::try_from(sample.available).or(Err(StorageError::Capacity))?;
        if size > available.saturating_sub(LIBRARY_RESERVE) {
            return Err(StorageError::Capacity);
        }
        let directory = self.directory.clone();
        let budget = self.budget;
        let stage = file::blocking(move || directory.allocate(size, budget)).await?;
        // A racing reservation invalidates our estimate. Drop the new
        // candidate rather than holding a registry lock across file I/O.
        if !self
            .registry
            .store
            .allocated_temporary(sample.revision)
            .await?
        {
            return Err(StorageError::Capacity);
        }
        Ok(stage)
    }
}

impl Files for LocalFiles {
    fn stage<'a>(
        &'a self,
        size: u64,
        expected: Option<[u8; 32]>,
        source: &'a mut dyn ByteStream,
    ) -> Operation<'a, Box<dyn Pending>> {
        Box::pin(async move {
            let stage = self.allocate(size).await?;
            let mut sink =
                tokio::fs::File::from_std(stage.file.try_clone().map_err(file::io_error)?);
            file::copy(size, source, &mut sink).await?;
            sink.flush().await.map_err(file::io_error)?;
            drop(sink);
            file::blocking(move || stage.finish(size, expected)).await
        })
    }

    fn open(&self, reference: ObjectRef) -> Operation<'_, Box<dyn Reader>> {
        let directory = self.directory.clone();
        Box::pin(file::blocking(move || directory.reader(reference)))
    }

    fn reconcile<'a>(&'a self, live: &'a [ObjectId]) -> Operation<'a, Vec<ObjectId>> {
        let directory = self.directory.clone();
        let generation = directory
            .publication
            .load(std::sync::atomic::Ordering::Acquire);
        let ids = live.to_vec();
        Box::pin(file::blocking(move || {
            directory.reconcile(&ids, generation)
        }))
    }
}

struct Lease {
    file: tokio::fs::File,
    path: PathBuf,
    remaining: u64,
}

impl Reader for Lease {
    fn path(&self) -> &Path {
        &self.path
    }
}

impl ByteStream for Lease {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            if self.remaining == 0 || buffer.is_empty() {
                return Ok(0);
            }
            let n = self.file.read(buffer).await.map_err(file::io_error)?;
            if n == 0 {
                return Err(StorageError::Unverified);
            }
            self.remaining = self
                .remaining
                .checked_sub(n as u64)
                .ok_or(StorageError::Unverified)?;
            Ok(n)
        })
    }
}
