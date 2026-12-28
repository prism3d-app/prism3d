//! In-process ports wired by the trusted release, never by request headers.

use std::{future::Future, pin::Pin};

use chrono::{DateTime, Utc};
use prism3d_contracts::{host::identity_v1::Caller, slicer_v1::PlateId};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    Error,
    model::{Job, Printer, ProjectId, RevisionId, Source},
};

/// An owner operation. A dependency that cannot verify access must return an error.
pub type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// The submitter, never a caller-supplied identity.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Owner(pub Uuid);

/// Equality evidence for the original Host history and grant, not a credential.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Authority {
    pub owner: Owner,
    pub revision: Uuid,
}

/// Current, scoped admission with the issuer's revocation fence.
#[must_use]
pub struct Hold {
    pub authority: Authority,
    pub guard: Box<dyn Send + Sync>,
}

impl Hold {
    /// Never let a replacement grant take over work from a previous grant.
    /// # Errors
    /// Refuse a different profile, grant version or Host history.
    pub(crate) fn verify(self, saved: Authority) -> Result<Self, Error> {
        (self.authority == saved)
            .then_some(self)
            .ok_or(Error::Forbidden)
    }
}

/// The release authenticates a request separately from a worker recheck.
pub enum Actor<'a> {
    User(&'a Caller),
    Worker(Authority),
}

/// Target and exact source are checked by their owners. A device upload has no
/// Library source and its job is accessible only to the authenticated owner.
#[derive(Clone, Copy)]
pub enum Scope<'a> {
    Preferences(&'a Printer),
    Configure(&'a Printer),
    File(Source),
    Slice(Source, &'a Printer),
}

/// Explicit save intent. Projects binds the key to this exact result and destination.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Save {
    pub destination: ProjectId,
    pub save_id: Uuid,
}

/// Trusted, release-bound Host and Projects ports. The background adapter
/// has no session or generic access to files, credentials or machine control.
pub trait Access: Send + Sync {
    /// UTC time shared by expiry and the worker.
    fn now(&self) -> DateTime<Utc>;

    /// Hold current Member/Admin admission and exact resource rights. Require
    /// Admin for Configure, and Machines for a connected target.
    /// # Errors
    /// Deny stale credentials, grants or resources. Never substitute identities.
    fn hold<'a>(&'a self, actor: Actor<'a>, scope: Scope<'a>) -> Operation<'a, Hold>;

    /// Save a complete result as a new revision through Projects. Check the
    /// destination independently under the supplied current source hold.
    /// # Errors
    /// Refuse stale access or a changed intent, never overwrite an existing save.
    fn save<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        bytes: Vec<u8>,
        intent: Save,
    ) -> Operation<'a, RevisionId>;
}
