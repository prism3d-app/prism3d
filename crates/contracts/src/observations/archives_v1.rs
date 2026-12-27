//! Read a selected interval of one recorded session without delegating
//! Storage access, recovery, file retrieval or equipment control.

use std::{future::Future, pin::Pin};

use super::measurements_v1::{
    BindingScope, Observation, PlaceId, Resource, ResourceOwner, Series, TimeRange,
};
use crate::{
    filament::drying_v1::SessionId,
    host::identity_v1::{Caller, IdentityError},
    ids::uuid_id,
    machines::print_records_v1::RecordedPrint,
};

/// Version of this in-process read interface, not the chunk encoding.
pub const VERSION: u16 = 1;

uuid_id!(
    /// Stable Observations session archive, independent of byte placement.
    ArchiveId
);

/// A requested slice. None of these identifiers establishes permission.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Request {
    pub archive: ArchiveId,
    pub series: Series,
    pub range: TimeRange,
}

/// Committed evidence from the resource owner, not a provisional attempt.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecordedSession {
    Print(RecordedPrint),
    Drying { session: SessionId, place: PlaceId },
}

/// The domain owner's current decision for the exact archive. It authorizes
/// the requested series and session-level gap metadata in the permitted interval.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Scope {
    pub archive: ArchiveId,
    pub session: RecordedSession,
    pub binding: BindingScope,
}

impl Scope {
    /// Check a registered verifier's decision before looking up an archive.
    /// The owner must still match the recorded session and exact binding.
    ///
    /// # Errors
    /// `Forbidden` for a different domain, resource, archive or series,
    /// or a request extending beyond the permitted half-open interval.
    pub fn check(self, domain: ResourceOwner, request: Request) -> Result<(), IdentityError> {
        let resource = match (domain, self.session) {
            (ResourceOwner::Machines, RecordedSession::Print(record)) => {
                Resource::Machine(record.target.machine)
            }
            (ResourceOwner::Filament, RecordedSession::Drying { place, .. }) => {
                Resource::Place(place)
            }
            _ => return Err(IdentityError::Forbidden),
        };
        if self.archive != request.archive
            || self.binding.resource != resource
            || self.binding.series != request.series
            || !self.binding.covers(request.range)
        {
            return Err(IdentityError::Forbidden);
        }
        Ok(())
    }
}

/// Release-registered Machines or Filament verifier, never caller-selected.
/// Recheck the caller, session association, binding revision and historical
/// interval from current authoritative state on every call.
pub trait ArchiveAccess: Send + Sync {
    /// # Errors
    /// Deny revoked, foreign or unverifiable authority. A graph grant alone
    /// does not authorize session evidence.
    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Scope, IdentityError>> + Send + 'a>>;
}

/// A capture limitation, not an observed outage.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GapReason {
    Disabled,
    Capacity,
    Interrupted,
    Sampled,
}

/// Session-wide capture limitation clipped to the requested interval.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Gap {
    pub over: TimeRange,
    pub reason: GapReason,
}

/// Exact measurements in delivery order and session-wide coverage limitations.
/// An empty selection does not prove the device was available.
#[derive(Debug, PartialEq)]
pub struct Slice {
    pub observations: Vec<Observation>,
    pub session_gaps: Vec<Gap>,
}

/// Refusals reveal no Storage references, credentials or backend details.
#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum ReadError {
    #[error(transparent)]
    Access(#[from] IdentityError),
    #[error("no such archive for this session and binding")]
    Missing,
    #[error("archive has not been finalized")]
    Pending,
    #[error("archive expired")]
    Expired,
    #[error("archive read exceeds its work budget")]
    Limit,
    #[error("archive evidence could not be verified")]
    Unavailable,
}

/// Read-only port. The release binds the verifier and work limits; the
/// consumer never receives a background publication or release capability.
pub trait ArchiveReader: Send + Sync {
    /// Return a point-in-time copy, not a lease through delivery. The owner
    /// must observe the same live publication after all Storage reads. Expiry
    /// visible at that snapshot refuses the read. Later expiry, including
    /// during the final permission checks, does not revoke the copy. Those
    /// checks must still succeed. Never reuse a result for another request.
    ///
    /// # Errors
    /// A failed check, changed decision or unreadable frame refuses the
    /// entire request. Never return an apparently successful prefix.
    fn read<'a>(
        &'a self,
        caller: &'a Caller,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Slice, ReadError>> + Send + 'a>>;
}
