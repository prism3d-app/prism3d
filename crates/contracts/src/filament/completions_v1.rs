//! Recorded dryer session completions for the registered Automations owner.
//! Neither a stock read nor a detector-input grant permits recovery here.

use std::{future::Future, num::NonZeroU64, pin::Pin};

use chrono::{DateTime, Utc};

use super::drying_v1::SessionId;
use crate::{
    automations_v1::{Mode, Place, Rule, Status, Trigger},
    binding::Binding,
    host::automation_access_v1::{AdminHold, RunHold},
    ids::uuid_id,
};

/// Version of the read contract and retained records.
pub const VERSION: u16 = 1;

uuid_id!(
    /// One Filament installation and exact dryer place.
    Source
);
uuid_id!(
    /// Rotated before cutover after a divergent restore.
    Generation
);

/// Prefix of one rule revision's completion stream. Zero precedes the first commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cursor {
    pub source: Source,
    pub generation: Generation,
    pub position: u64,
}

/// An initial completion (revision one) or a correction, never spool visits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Completion {
    pub session: SessionId,
    pub revision: NonZeroU64,
    pub ended_at: DateTime<Utc>,
    pub position: NonZeroU64,
}

/// Owner refusals, distinct from a verified empty suffix.
#[derive(Clone, Copy, Debug, thiserror::Error, PartialEq, Eq)]
pub enum Error {
    #[error("wrong registration or rule scope")]
    Forbidden,
    #[error("the selected dryer is missing")]
    Missing,
    #[error("Filament cannot establish access or read history")]
    Unavailable,
    #[error("checkpoint expired")]
    Expired,
    #[error("different history or checkpoint beyond the committed tail")]
    Divergent,
    #[error("missing or unsupported completion evidence")]
    Gap,
}

/// Registration for the trusted release adapter only.
pub struct Grant(Binding);

/// Matching verifier kept in Filament.
pub struct Verifier(Binding);

/// Rebind on restart. This registration alone conveys no Host authority.
#[must_use]
pub fn bind() -> (Grant, Verifier) {
    let binding = Binding::new();
    (Grant(binding.clone()), Verifier(binding))
}

impl Verifier {
    /// Check the caller before resolving any place.
    /// # Errors
    /// Refuses a different release registration.
    pub fn authorize(&self, grant: &Grant) -> Result<(), Error> {
        self.0
            .matches(&grant.0)
            .then_some(())
            .ok_or(Error::Forbidden)
    }
}

/// Resolve only a real enabled drying rule, not a free-standing place argument.
/// # Errors
/// Refuses a missing identity, another trigger, or a disabled revision.
pub fn dryer(status: Status) -> Result<Place, Error> {
    let Rule {
        mode: Mode::Enabled,
        trigger: Trigger::DryingCompleted { place },
        ..
    } = status.rule
    else {
        return Err(Error::Forbidden);
    };
    if status.id.0.is_nil() || status.revision.0.is_nil() || place.0.is_nil() {
        return Err(Error::Forbidden);
    }
    Ok(place)
}

/// One bounded owner operation.
pub type Read<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// Keep this lease and the corresponding Host hold through commit or dispatch.
/// The caller cannot change the place, authority or rule on a lease.
pub trait Replay: Send + Sync {
    /// Verified activation boundary, not a client-selected starting point.
    fn tail(&self) -> Cursor;

    /// Read the next contiguous position up to this lease's tail.
    /// # Errors
    /// Refuses a stale or incomplete prefix rather than returning `None`.
    fn next(&self, after: Cursor) -> Read<'_, Option<Completion>>;
}

/// Request-local adapter. Never retain it outside the interactive Host hold.
pub trait Interactive: Send + Sync {
    /// Check the current Admin can see the historical reference.
    /// # Errors
    /// Refuses unrelated rule types and unauthorized references.
    fn visible(&self, rule: Rule) -> Result<(), Error>;

    /// Resolve the exact live dryer for enable or preview.
    /// # Errors
    /// Refuses an unverifiable resource or history.
    fn open(&self, status: Status) -> Read<'_, Box<dyn Replay>>;
}

/// The release holds the original Host permission for the whole operation.
pub trait Completions: Send + Sync {
    /// Bind one interactive request, not a reusable background capability.
    /// # Errors
    /// Refuses a foreign registration or invalid Admin.
    fn admin(&self, grant: &Grant, hold: &AdminHold) -> Result<Box<dyn Interactive>, Error>;

    /// Use only the rule and enabler verified by Host for this sweep.
    /// # Errors
    /// Refuses a foreign registration or unavailable scope.
    fn execution<'a>(&'a self, grant: &'a Grant, hold: &'a RunHold) -> Read<'a, Box<dyn Replay>>;
}
