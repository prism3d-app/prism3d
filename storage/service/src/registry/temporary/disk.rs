use rustix::fs::{self, AtFlags, Dir, FallocateFlags, Mode, OFlags};
use std::{
    collections::HashSet,
    fs::TryLockError,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use super::*;
use file::io_error;

// Even an empty partial write occupies a block and a directory entry.
const BLOCK: u64 = 4096;
const PREFIX: &str = ".temporary-";

pub(super) struct Directory {
    path: PathBuf,
    root: File,
    marker: RootMarkerId,
    writer: File,
    gate: Mutex<()>,
    pub(super) publication: AtomicU64,
}

fn leaf(id: ObjectId) -> String {
    format!("{PREFIX}{}", Uuid::from(id))
}

fn same(a: &File, b: &File) -> Result<(), StorageError> {
    let a = a.metadata().map_err(io_error)?;
    let b = b.metadata().map_err(io_error)?;
    if (a.dev(), a.ino()) != (b.dev(), b.ino()) {
        return Err(StorageError::WrongRoot);
    }
    Ok(())
}

impl Directory {
    pub(super) fn open(
        path: PathBuf,
        marker: RootMarkerId,
        library: &File,
    ) -> Result<Self, StorageError> {
        let root =
            open_verified_root(&path, root::MARKER, marker).or(Err(StorageError::WrongRoot))?;
        let metadata = root.metadata().map_err(io_error)?;
        if metadata.dev() != library.metadata().map_err(io_error)?.dev()
            || metadata.mode() & 0o077 != 0
        {
            return Err(StorageError::WrongRoot);
        }
        let writer = regular_file(&root, root::MARKER.as_ref()).map_err(io_error)?;
        writer.try_lock().or(Err(StorageError::Conflict))?;
        Ok(Self {
            path,
            root,
            marker,
            writer,
            gate: Mutex::new(()),
            publication: AtomicU64::new(0),
        })
    }

    fn verified(&self) -> Result<(), StorageError> {
        let current = open_verified_root(&self.path, root::MARKER, self.marker)
            .or(Err(StorageError::WrongRoot))?;
        same(&current, &self.root)?;
        let marker = regular_file(&current, root::MARKER.as_ref()).map_err(io_error)?;
        same(&marker, &self.writer)
    }

    // Inspect the complete directory before deleting anything. An unfamiliar
    // entry or alias is a custody problem, not a candidate for cleanup.
    fn inventory(&self) -> Result<Vec<(ObjectId, u64)>, StorageError> {
        self.verified()?;
        let mut rows = Vec::new();
        let entries = Dir::read_from(&self.root).map_err(io_error)?;
        for entry in entries {
            let entry = entry.map_err(io_error)?;
            let name = entry
                .file_name()
                .to_str()
                .or(Err(StorageError::WrongRoot))?;
            if matches!(name, "." | ".." | root::MARKER) {
                continue;
            }
            let id = name
                .strip_prefix(PREFIX)
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or(StorageError::WrongRoot)?;
            if leaf(id.into()) != name {
                return Err(StorageError::WrongRoot);
            }
            let file = regular_file(&self.root, name.as_ref()).map_err(io_error)?;
            rows.push((
                id.into(),
                file.metadata().map_err(io_error)?.len().max(BLOCK),
            ));
        }
        Ok(rows)
    }

    pub(super) fn allocate(
        self: &Arc<Self>,
        size: u64,
        budget: u64,
    ) -> Result<Candidate, StorageError> {
        let _gate = self.gate.lock().or(Err(StorageError::Uncertain))?;
        let used = self
            .inventory()?
            .into_iter()
            .fold(0_u64, |total, (_, n)| total.saturating_add(n));
        if size.max(BLOCK) > budget.saturating_sub(used) {
            return Err(StorageError::Capacity);
        }
        let object = ObjectId::from(Uuid::new_v4());
        let flags =
            OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = fs::openat(&self.root, leaf(object), flags, Mode::RUSR | Mode::WUSR)
            .map_err(io_error)?;
        let stage = Candidate {
            directory: self.clone(),
            object,
            file: fd.into(),
            keep: false,
        };
        let allocated = stage
            .file
            .try_lock_shared()
            .or(Err(StorageError::Conflict))
            .and_then(|()| {
                fs::fallocate(&stage.file, FallocateFlags::empty(), 0, size).map_err(io_error)
            });
        drop(_gate);
        allocated?;
        Ok(stage)
    }

    fn unlink(&self, id: ObjectId, file: &File) -> Result<(), StorageError> {
        self.verified()?;
        let name = leaf(id);
        let current = regular_file(&self.root, name.as_ref()).map_err(io_error)?;
        same(&current, file)?;
        fs::unlinkat(&self.root, name, AtFlags::empty()).map_err(io_error)?;
        Ok(())
    }

    pub(super) fn reconcile(
        &self,
        live: &[ObjectId],
        generation: u64,
    ) -> Result<Vec<ObjectId>, StorageError> {
        let _gate = self.gate.lock().or(Err(StorageError::Uncertain))?;
        let protected: HashSet<_> = live.iter().copied().collect();
        if protected.len() != live.len() {
            return Err(StorageError::Conflict);
        }
        let present: HashSet<_> = self.inventory()?.into_iter().map(|(id, _)| id).collect();
        if !protected.is_subset(&present) {
            // A mismatch may be an incomplete or divergent restore, not
            // permission to delete anything absent from the owner snapshot.
            return Ok(protected.difference(&present).copied().collect());
        }
        let mut changed = false;
        for id in present {
            if protected.contains(&id) {
                continue;
            }
            let file = regular_file(&self.root, leaf(id).as_ref()).map_err(io_error)?;
            match file.try_lock() {
                Ok(()) => (),
                Err(TryLockError::WouldBlock) => continue,
                Err(TryLockError::Error(error)) => return Err(io_error(error)),
            }
            // A cancelled owner's blocking sweep can outlive the original
            // gate. Check after acquiring the exclusive lock: publication
            // bumps this counter while still holding its shared lock.
            if generation != self.publication.load(Ordering::Acquire) {
                break;
            }
            self.unlink(id, &file)?;
            changed = true;
        }
        if changed {
            self.root.sync_all().map_err(io_error)?;
        }
        Ok(Vec::new())
    }

    pub(super) fn reader(&self, reference: ObjectRef) -> Result<Box<dyn Reader>, StorageError> {
        self.verified()?;
        let name = leaf(reference.object);
        let mut file = regular_file(&self.root, name.as_ref()).map_err(io_error)?;
        file.try_lock_shared().or(Err(StorageError::Unavailable))?;
        let current = regular_file(&self.root, name.as_ref()).map_err(io_error)?;
        same(&current, &file)?;
        if file::digest(&file, reference.content.bytes)? != reference.content.sha256 {
            return Err(StorageError::Unverified);
        }
        file.rewind().map_err(io_error)?;
        Ok(Box::new(Lease {
            file: tokio::fs::File::from_std(file),
            path: self.path.join(name),
            remaining: reference.content.bytes,
        }))
    }
}

pub(super) struct Candidate {
    directory: Arc<Directory>,
    object: ObjectId,
    pub(super) file: File,
    keep: bool,
}

impl Candidate {
    pub(super) fn finish(
        mut self,
        size: u64,
        expected: Option<[u8; 32]>,
    ) -> Result<Box<dyn Pending>, StorageError> {
        self.file.sync_all().map_err(io_error)?;
        self.file.rewind().map_err(io_error)?;
        let sha256 = file::digest(&self.file, size)?;
        if expected.is_some_and(|digest| digest != sha256) {
            return Err(StorageError::Unverified);
        }
        self.directory.verified()?;
        let current =
            regular_file(&self.directory.root, leaf(self.object).as_ref()).map_err(io_error)?;
        same(&current, &self.file)?;
        self.directory.root.sync_all().map_err(io_error)?;
        let reference = ObjectRef {
            object: self.object,
            content: Content {
                bytes: size,
                sha256,
            },
        };
        Ok(Box::new(Ready {
            stage: self,
            reference,
        }))
    }
}

impl Drop for Candidate {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        let Ok(_gate) = self.directory.gate.lock() else {
            return;
        };
        if let Err(error) = self.directory.unlink(self.object, &self.file) {
            tracing::warn!(%error,"temporary stage awaits verified reconciliation");
        }
    }
}

struct Ready {
    stage: Candidate,
    reference: ObjectRef,
}

impl Pending for Ready {
    fn reference(&self) -> ObjectRef {
        self.reference
    }
    fn publish(mut self: Box<Self>) -> ObjectRef {
        self.stage
            .directory
            .publication
            .fetch_add(1, Ordering::Release);
        self.stage.keep = true;
        self.reference
    }
}
