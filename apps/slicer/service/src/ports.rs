//! In-process ports wired by the trusted release, never by request headers.

use std::{future::Future, pin::Pin};

use axum::extract::Multipart;
use chrono::{DateTime, Utc};
use prism3d_contracts::{host::identity_v1::Caller, slicer_v2::PlateId};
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

/// Current request admission and any resource guard supplied by Projects.
#[must_use]
pub struct Hold {
    pub owner: Owner,
    pub guard: Box<dyn Send + Sync>,
}

impl Hold {
    pub(crate) fn verify(&self, saved: Owner) -> Result<(), Error> {
        (self.owner == saved).then_some(()).ok_or(Error::Missing)
    }
}

/// Target and exact source are checked by their owners. A device upload has no
/// Library source and its job is accessible only to the authenticated owner.
#[derive(Clone, Copy)]
pub enum Scope<'a> {
    /// Discover curated profiles without accessing any connected printer or file.
    Profiles,
    Preferences(&'a Printer),
    Configure(&'a Printer),
    File(Source),
    /// Revalidate the exact original revisions in one check before listing.
    History(&'a [Source]),
    Slice(Source, &'a Printer),
}

/// Explicit save intent. Projects binds the key to this exact result and destination.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Save {
    pub destination: ProjectId,
    pub save_id: Uuid,
    /// Display stem. The owner derives the extension from the actual result.
    pub name: String,
}

/// Exact Library revisions published together for an original and its result.
#[derive(Serialize)]
pub struct DeviceSaved {
    pub project_id: ProjectId,
    pub source_revision_id: RevisionId,
    pub revision_id: RevisionId,
}

/// Workspace supplies trusted request admission and Library operations.
/// The worker has no session or Library access.
pub trait Access: Send + Sync {
    /// UTC time shared by expiry and the worker.
    fn now(&self) -> DateTime<Utc>;

    /// Hold current User/Admin admission and exact resource rights. Require
    /// Admin for Configure. Printer choices never prove machine access.
    /// # Errors
    /// Deny stale credentials, grants or resources. Never substitute identities.
    fn hold<'a>(&'a self, caller: &'a Caller, scope: Scope<'a>) -> Operation<'a, Hold>;

    /// Save a complete result as a new revision through Projects. Check the
    /// destination independently under the supplied current source hold.
    /// # Errors
    /// Refuse stale access or a changed intent, never overwrite an existing save.
    fn save<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        bytes: crate::Download,
        intent: Save,
    ) -> Operation<'a, RevisionId>;

    /// Save a private device result together with its uploaded original. The
    /// Library owns the multipart payload and spools it under its transfer limit.
    /// # Errors
    /// Refuse incomplete uploads, missing access or a changed save intent.
    fn save_device<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        output: crate::Download,
        upload: Multipart,
    ) -> Operation<'a, DeviceSaved>;
}
