//! Private, local-only files that are safe to omit from installation backups.

use super::objects_v1::{ByteStream, ObjectId, ObjectRef, Operation, OwnerGrant, StorageError};
use std::{path::Path, pin::Pin, sync::Arc};
use uuid::Uuid;

/// Version of the disposable volume interface, not a retained object format.
pub const VERSION: u16 = 1;

/// Only a new owner history requires a new empty area. An existing one can
/// resume its marked directory or restore into an empty verified directory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mount {
    Fresh,
    Resume,
}

impl Mount {
    /// A fresh database can never adopt files left by another history.
    #[must_use]
    pub fn accepts_marker(self) -> bool {
        matches!(self, Self::Resume)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum MountError {
    #[error("temporary files need a local filesystem that supports block preallocation")]
    Preallocation,
    #[error(transparent)]
    Storage(#[from] StorageError),
}

pub type MountOperation<'a> =
    Pin<Box<dyn Future<Output = Result<Arc<dyn Files>, MountError>> + Send + 'a>>;

/// Deployment binds this factory to exactly one owner and one local directory.
pub trait TemporaryArea: Send + Sync {
    /// Mount only after verifying the owner database and its history.
    fn mount<'a>(&'a self, grant: &'a OwnerGrant, history: Uuid, mode: Mount)
    -> MountOperation<'a>;
}

/// Uncommitted files are discarded when dropped. Disarm cleanup immediately
/// before the database may commit a link; reconciliation handles ambiguity.
pub trait Pending: Send + Sync {
    fn reference(&self) -> ObjectRef;
    fn publish(self: Box<Self>) -> ObjectRef;
}

/// The local file is verified in full before handoff. A trusted native
/// launcher can bind this one file read-only while holding the lease.
pub trait Reader: ByteStream + Sync {
    fn path(&self) -> &Path;
}

/// Possession of the mounted handle grants access only in this namespace.
pub trait Files: Send + Sync {
    /// Reserve and stage a bounded, exact stream. Check a supplied checksum
    /// or record the computed checksum for a newly generated result.
    fn stage<'a>(
        &'a self,
        size: u64,
        expected: Option<[u8; 32]>,
        source: &'a mut dyn ByteStream,
    ) -> Operation<'a, Box<dyn Pending>>;
    fn open(&self, reference: ObjectRef) -> Operation<'_, Box<dyn Reader>>;
    /// Given a complete committed inventory, unlink unprotected orphans.
    /// Return references missing from the verified directory.
    fn reconcile<'a>(&'a self, live: &'a [ObjectId]) -> Operation<'a, Vec<ObjectId>>;
}
