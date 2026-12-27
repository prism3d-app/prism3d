//! A read-only selection from an owner's approved placements for new bytes.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{LocationId, Operation};

/// Equality tokens only. Even accepting the same revision again after
/// withdrawal produces a different approval.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyRef {
    pub id: Uuid,
    pub revision: Uuid,
    pub approval: Uuid,
}

impl PolicyRef {
    /// A missing equality token cannot identify a stored approval. This
    /// structural check never substitutes for a catalog lookup.
    #[must_use]
    pub fn is_complete(self) -> bool {
        !self.id.is_nil() && !self.revision.is_nil() && !self.approval.is_nil()
    }
}

/// Safe for an authorized editor. No location or transition information.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Choice {
    pub policy: PolicyRef,
    pub name: String,
}

/// Bound by trusted composition to the owner's grant and permitted subjects.
/// Cannot change assignments, reserve space or move or read existing bytes.
pub trait Catalog: Send + Sync {
    /// List current approvals with a verified initial destination.
    fn choices(&self) -> Operation<'_, Vec<Choice>>;

    /// Check the exact approvals and hold their revisions through the owner's
    /// settings commit. Drop before any other Storage operation.
    fn hold<'a>(&'a self, policies: &'a [PolicyRef]) -> Operation<'a, Box<dyn Send>>;

    /// Recheck the saved approval at selection time, never a mutable default.
    fn initial(&self, policy: PolicyRef) -> Operation<'_, LocationId>;
}
