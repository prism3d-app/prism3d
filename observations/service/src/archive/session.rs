//! Immutable, owner-selected evidence. Never infer a job or an outcome from
//! the first available chunk, or infer continuous coverage from its contents.

use prism3d_contracts::{
    machines::{
        JobId,
        dispatch_v1::MachineBinding,
        print_records_v1::{RecordedPrint, RecordingThreshold},
    },
    observations::measurements_v1::{PlaceId, Resource, TimeRange},
    storage::objects_v1::{Content, LocationId, WriteRequest},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use prism3d_contracts::observations::archives_v1::GapReason;

use super::{ArchiveError, ChunkError, ChunkKey, MAX_BYTES, wire};

// Bound the metadata read separately from the per-frame byte limit.
// 4096 ten-minute frames allow over a week at four concurrent series.
pub(crate) const MAX_ENTRIES: usize = 4096;

pub use prism3d_contracts::observations::capture_v1::archives::Outcome;

// Published plan v1 predates the Settings spelling of these outcomes.
#[derive(Serialize, Deserialize)]
#[serde(remote = "Outcome")]
enum StoredOutcome {
    Succeeded,
    Failed,
    Interrupted,
}

/// Stable owner identity known before recording qualification. No filename,
/// upload, dispatch or connection address can substitute for this identity.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Attempt {
    Print { job: JobId, target: MachineBinding },
    Drying { session: Uuid, place: PlaceId },
}

impl Attempt {
    pub(crate) fn resource(self) -> Resource {
        match self {
            Self::Print { target, .. } => Resource::Machine(target.machine),
            Self::Drying { place, .. } => Resource::Place(place),
        }
    }
}

/// A committed domain record, independent of files and dispatch attempts.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Session(Origin);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Origin {
    Print {
        job: Uuid,
        machine: Uuid,
        revision: Uuid,
        #[serde(with = "Threshold")]
        threshold: RecordingThreshold,
        recorded_at: (i64, u32),
    },
    Drying {
        session: Uuid,
        place: Uuid,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "RecordingThreshold")]
enum Threshold {
    Acceptance,
    FirstFlow,
    Completion,
}

impl Session {
    pub(crate) fn attempt(self) -> Attempt {
        match self.0 {
            Origin::Print {
                job,
                machine,
                revision,
                ..
            } => Attempt::Print {
                job: job.into(),
                target: MachineBinding {
                    machine: machine.into(),
                    revision: revision.into(),
                },
            },
            Origin::Drying { session, place } => Attempt::Drying {
                session,
                place: place.into(),
            },
        }
    }

    /// Use only Machines' qualified record, including for an external print.
    #[must_use]
    pub fn print(record: RecordedPrint) -> Self {
        Self(Origin::Print {
            job: record.print.into(),
            machine: record.target.machine.into(),
            revision: record.target.revision.into(),
            threshold: record.threshold,
            recorded_at: wire::stamp(record.recorded_at),
        })
    }

    /// Use the durable Filament session and its verified place.
    #[must_use]
    pub fn drying(session: Uuid, place: PlaceId) -> Self {
        Self(Origin::Drying {
            session,
            place: place.into(),
        })
    }

    pub(crate) fn identity(self) -> (&'static str, Uuid) {
        match self.0 {
            Origin::Print { job, .. } => ("print", job),
            Origin::Drying { session, .. } => ("drying", session),
        }
    }

    fn resource(self, outcome: Outcome) -> Result<Resource, ArchiveError> {
        match self.0 {
            Origin::Print {
                machine,
                revision,
                threshold,
                recorded_at,
                ..
            } => {
                if machine.is_nil()
                    || revision.is_nil()
                    || chrono::DateTime::from_timestamp(recorded_at.0, recorded_at.1).is_none()
                    || (threshold == RecordingThreshold::Completion
                        && outcome != Outcome::Succeeded)
                {
                    return Err(ArchiveError::Invalid);
                }
                Ok(Resource::Machine(machine.into()))
            }
            Origin::Drying { place, .. } if place.is_nil() => Err(ArchiveError::Invalid),
            Origin::Drying { place, .. } => Ok(Resource::Place(place.into())),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "GapReason")]
enum StoredReason {
    Disabled,
    Capacity,
    Interrupted,
    Sampled,
}

/// Uncovered half-open interval, even when no sample arrived during it.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(into = "StoredGap", try_from = "StoredGap")]
pub struct Gap {
    pub over: TimeRange,
    pub reason: GapReason,
}

#[derive(Serialize, Deserialize)]
struct StoredGap(
    (i64, u32),
    (i64, u32),
    #[serde(with = "StoredReason")] GapReason,
);

impl From<Gap> for StoredGap {
    fn from(gap: Gap) -> Self {
        Self(
            wire::stamp(gap.over.start()),
            wire::stamp(gap.over.end()),
            gap.reason,
        )
    }
}

impl TryFrom<StoredGap> for Gap {
    type Error = ChunkError;

    fn try_from(gap: StoredGap) -> Result<Self, Self::Error> {
        Ok(Self {
            over: wire::range(gap.0, gap.1)?,
            reason: gap.2,
        })
    }
}

/// The owner expectation, not a Storage publication receipt.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub key: ChunkKey,
    #[serde(with = "Digest")]
    pub content: Content,
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Content", deny_unknown_fields)]
struct Digest {
    bytes: u64,
    sha256: [u8; 32],
}

impl Frame {
    fn check_position(
        &self,
        id: Uuid,
        index: usize,
        resource: Resource,
    ) -> Result<(), ArchiveError> {
        self.key.check()?;
        if self.key.archive != id
            || usize::try_from(self.key.ordinal) != Ok(index)
            || self.key.binding.resource != resource
            || Uuid::from(self.key.binding.revision).is_nil()
            || !(1..=MAX_BYTES as u64).contains(&self.content.bytes)
        {
            return Err(ArchiveError::Invalid);
        }
        Ok(())
    }

    // Archive IDs are never reused. The ordinal and this derivation are
    // part of the v1 journal, not fresh random IDs on each recovery attempt.
    pub(super) fn request(self, location: LocationId, attempt: u32) -> WriteRequest {
        let original = Uuid::new_v5(&self.key.archive, &self.key.ordinal.to_be_bytes());
        let id = match attempt {
            0 => original,
            generation => Uuid::new_v5(&original, &generation.to_be_bytes()),
        };
        WriteRequest {
            id: id.into(),
            location,
            content: self.content,
        }
    }
}

/// Sealed decision supplied only by the trusted capture adapter. Include
/// every selected frame and every known interruption, not a readable prefix.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub session: Session,
    #[serde(with = "StoredOutcome")]
    pub outcome: Outcome,
    /// Frozen at seal time. Older selections have no automatic expiry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(with = "location")]
    pub location: LocationId,
    pub frames: Vec<Frame>,
    pub gaps: Vec<Gap>,
}

mod location {
    use prism3d_contracts::storage::objects_v1::LocationId;
    use serde::{Deserialize, Serialize};
    use uuid::Uuid;
    pub(super) fn serialize<S: serde::Serializer>(
        id: &LocationId,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        Uuid::from(*id).serialize(s)
    }
    pub(super) fn deserialize<'a, D: serde::Deserializer<'a>>(
        d: D,
    ) -> Result<LocationId, D::Error> {
        Uuid::deserialize(d).map(Into::into)
    }
}

impl Plan {
    pub(crate) fn check(&self) -> Result<Uuid, ArchiveError> {
        let id = self
            .frames
            .first()
            .ok_or(ArchiveError::Invalid)?
            .key
            .archive;
        let resource = self.session.resource(self.outcome)?;
        if self.session.identity().1.is_nil()
            || Uuid::from(self.location).is_nil()
            || self.frames.len() > MAX_ENTRIES
            || self.gaps.len() > MAX_ENTRIES
        {
            return Err(ArchiveError::Invalid);
        }
        for (index, frame) in self.frames.iter().enumerate() {
            frame.check_position(id, index, resource)?;
            if self
                .expires_at
                .is_some_and(|at| at <= frame.key.range.end())
            {
                return Err(ArchiveError::Invalid);
            }
        }
        Ok(id)
    }
}
