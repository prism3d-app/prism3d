//! Private image participation for the expanded owner roster. Reuse v1's
//! immutable artifact and history identities, never its closed role set.

use crate::snapshots_v1::{
    ExternalRequirement, Grant, Image, Module as Original, Operation, SnapshotBytes, SnapshotKey,
};
use crate::storage::objects_v1::{ObjectRef, OwnerId};

/// Owner interface only. No v1 manifest can describe the new roster.
pub const VERSION: u16 = 2;

/// Durable release role, independent of its storage namespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Module {
    Original(Original),
    Automations,
}

/// Exact registered owner at a release cut.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Owner {
    pub module: Module,
    pub namespace: OwnerId,
}

/// One action; read authorization includes the full descriptor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Capture,
    Open(Image),
    Release,
}

/// Deployment-admitted Host capability, not workshop Admin authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub key: SnapshotKey,
    pub owner: Owner,
    pub action: Action,
}

impl Owner {
    /// Bind a single action to this exact role, namespace and recovery point.
    #[must_use]
    pub fn scope(self, key: SnapshotKey, action: Action) -> Scope {
        Scope {
            key,
            owner: self,
            action,
        }
    }
}

/// Complete report for one owner, not evidence of installation readiness.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Capture {
    pub key: SnapshotKey,
    pub owner: Owner,
    pub image: Image,
    pub objects: Vec<ObjectRef>,
    pub requirements: Vec<ExternalRequirement>,
}

/// Call under deployment custody only. The coordinator must exclude
/// overlapping writes and prohibit reuse of an accepted point.
pub trait SnapshotOwner: Send + Sync {
    /// Capture exactly the admitted cut and inventory.
    /// # Errors
    /// Refuses unauthorized, conflicting or unverifiable exports.
    fn capture<'a>(&'a self, grant: &'a Grant<Scope>, key: SnapshotKey) -> Operation<'a, Capture>;

    /// Serve only the original verified image, under a reader lease.
    /// # Errors
    /// Refuses unauthorized, absent or damaged images.
    fn open<'a>(
        &'a self,
        grant: &'a Grant<Scope>,
        key: SnapshotKey,
        image: Image,
    ) -> Operation<'a, Box<dyn SnapshotBytes>>;

    /// Remove staged bytes only after Host fences new readers.
    /// # Errors
    /// Refuses unauthorized or unverifiable cleanup.
    fn release<'a>(&'a self, grant: &'a Grant<Scope>, key: SnapshotKey) -> Operation<'a, ()>;
}
