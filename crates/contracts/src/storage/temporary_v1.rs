//! Private, local-only files that are safe to omit from installation backups.

use super::objects_v1::{ByteStream, ObjectId, ObjectRef, Operation, OwnerGrant};
use std::{path::Path, sync::Arc};
use uuid::Uuid;

/// Version of the disposable volume interface, not a retained object format.
pub const VERSION: u16 = 1;

/// Only trusted startup can initialize an empty area. A restart must find
/// the original marker. Restore explicitly supplies a fresh empty directory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mount {
    Fresh,
    Resume,
    Restore,
}

impl Mount {
    /// Only an explicit initialization intent may create a marker. A
    /// missing mount during an ordinary restart must never become a fresh one.
    #[must_use]
    pub fn initialize_empty(self) -> bool {
        match self {
            Self::Fresh | Self::Restore => true,
            Self::Resume => false,
        }
    }
}

/// Deployment binds this factory to exactly one owner and one local directory.
pub trait TemporaryArea: Send + Sync {
    /// Mount only after verifying the owner database and its history.
    fn mount<'a>(
        &'a self,
        grant: &'a OwnerGrant,
        history: Uuid,
        mode: Mount,
    ) -> Operation<'a, Arc<dyn Files>>;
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
