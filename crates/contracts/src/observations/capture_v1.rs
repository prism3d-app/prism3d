//! Capture choices for normalized measurements, never a polling or control request.

pub mod archives;
pub mod display;
pub mod graph;
pub mod keys;
pub mod recovery;
pub mod retention;

use std::{
    collections::{BTreeMap, HashMap},
    num::NonZeroU32,
    pin::Pin,
};

use super::measurements_v1::{BindingScope, DeviceId, Series, SourceGeneration, SourceId};
use crate::{
    host::identity_v1::{Caller, IdentityError},
    ids::uuid_id,
};

/// Version of the in-process capture policy.
pub const VERSION: u16 = 1;

uuid_id!(
    /// Identifies a reusable capture profile, independent of its display name.
    #[derive(serde::Serialize, serde::Deserialize)]
    ProfileId
);
uuid_id!(
    /// Equality token covering the configuration and the registered bindings.
    Revision
);
uuid_id!(
    /// Automation owner's identifier for a rule that needs detector input.
    RuleId
);

/// Device overrides and assignments never follow a replacement source generation.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Device {
    pub source: SourceId,
    pub generation: SourceGeneration,
    pub device: DeviceId,
}

impl From<Series> for Device {
    fn from(series: Series) -> Self {
        Self {
            source: series.source,
            generation: series.generation,
            device: series.device,
        }
    }
}

/// Operating state reported by the producer, independent of job recording.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Phase {
    Idle,
    Preparation,
    Print,
    Pause,
    Fault,
    Cooldown,
}

/// All states, in display order.
pub const PHASES: [Phase; 6] = [
    Phase::Idle,
    Phase::Preparation,
    Phase::Print,
    Phase::Pause,
    Phase::Fault,
    Phase::Cooldown,
];

/// A reading can serve more than one purpose without another collection pass.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Purpose {
    History,
    PreEvent,
    Detector,
    Archive,
}

/// Every independent destination for a received input.
pub const PURPOSES: [Purpose; 4] = [
    Purpose::History,
    Purpose::PreEvent,
    Purpose::Detector,
    Purpose::Archive,
];

/// Received fidelity. An interval is a minimum spacing, not a freshness promise.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Sampling {
    Off,
    IntervalSeconds(NonZeroU32),
    OnChange,
    Full,
}

/// A missing cell inherits. An explicit `Off` masks every less specific choice.
pub type Schedule = BTreeMap<(Phase, Purpose), Sampling>;

/// Named template shared by any number of devices.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Profile {
    pub name: String,
    pub schedule: Schedule,
}

/// Starting points, not installation defaults. The operator names the copy.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Preset {
    MonitoringOnly,
    Diagnostics,
    FullArchival,
}

impl Preset {
    /// Diagnostics and archival inherit unrelated choices, including detector inputs.
    #[must_use]
    pub fn schedule(self) -> Schedule {
        let (purposes, sampling): (&[Purpose], Sampling) = match self {
            Self::MonitoringOnly => (&PURPOSES, Sampling::Off),
            Self::Diagnostics => (&[Purpose::History], Sampling::Full),
            Self::FullArchival => (&[Purpose::Archive], Sampling::Full),
        };
        let mut schedule = Schedule::new();
        for phase in PHASES {
            for &purpose in purposes {
                schedule.insert((phase, purpose), sampling);
            }
        }
        schedule
    }
}

/// Editable copy. Replace against the revision read, never a newer revision.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Configuration {
    /// Unspecified workshop cells are off.
    pub workshop: Schedule,
    pub profiles: HashMap<ProfileId, Profile>,
    /// Remove a key to unassign without touching either kind of override.
    pub assignments: HashMap<Device, ProfileId>,
    pub devices: HashMap<Device, Schedule>,
    pub series: HashMap<Series, Schedule>,
    /// Explicit graph and pre-event limits, separate from sampling.
    pub retention: retention::Rules,
}

/// One coherent view for editing, bulk assignment and preview.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settings {
    pub revision: Revision,
    pub configuration: Configuration,
}

/// Layer supplying one setting, not the entire schedule.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    /// Composition-time bounds when no Admin has set this choice.
    Release,
    Workshop,
    Profile(ProfileId),
    Device,
    Series,
}

/// The value and explanation Settings should show together.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Effective {
    pub sampling: Sampling,
    pub origin: Origin,
}

impl Configuration {
    /// Resolve one cell independently of every other purpose and state.
    #[must_use]
    pub fn resolve(&self, series: Series, phase: Phase, purpose: Purpose) -> Effective {
        let device = Device::from(series);
        let cell = (phase, purpose);
        if let Some(&sampling) = self.series.get(&series).and_then(|s| s.get(&cell)) {
            return Effective {
                sampling,
                origin: Origin::Series,
            };
        }
        if let Some(&sampling) = self.devices.get(&device).and_then(|s| s.get(&cell)) {
            return Effective {
                sampling,
                origin: Origin::Device,
            };
        }
        if let Some(&id) = self.assignments.get(&device)
            && let Some(profile) = self.profiles.get(&id)
            && let Some(&sampling) = profile.schedule.get(&cell)
        {
            return Effective {
                sampling,
                origin: Origin::Profile(id),
            };
        }
        Effective {
            sampling: self.workshop.get(&cell).copied().unwrap_or(Sampling::Off),
            origin: Origin::Workshop,
        }
    }
}

/// Detail a rule needs from a particular binding. Sparse changes cannot
/// substitute for periodic samples, or periodic samples for change edges.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Required {
    EveryReading,
    EveryChange,
    IntervalSeconds(NonZeroU32),
}

/// One rule input, supplied by its owner rather than an editable profile.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Requirement {
    pub rule: RuleId,
    pub detail: Required,
}

/// Exact registered consumer and any dependencies on this series.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Consumer {
    pub scope: BindingScope,
    pub requirements: Vec<Requirement>,
}

/// Policy eligibility alone; even sufficient capture cannot prove live safety.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Eligibility {
    Disabled,
    TooCoarse,
    Sufficient,
}

impl Required {
    /// Check the resolved detector setting without requesting finer capture.
    #[must_use]
    pub fn check(self, sampling: Sampling) -> Eligibility {
        match sampling {
            Sampling::Off => Eligibility::Disabled,
            Sampling::Full => Eligibility::Sufficient,
            Sampling::OnChange if self == Self::EveryChange => Eligibility::Sufficient,
            Sampling::IntervalSeconds(period) if matches!(self, Self::IntervalSeconds(limit) if period <= limit) => {
                Eligibility::Sufficient
            }
            Sampling::OnChange | Sampling::IntervalSeconds(_) => Eligibility::TooCoarse,
        }
    }
}

/// Consequence of changing the detector cell for a single rule input.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RuleImpact {
    pub binding: BindingScope,
    pub rule: RuleId,
    pub before: Eligibility,
    pub after: Eligibility,
}

/// Current detector eligibility and whether policy has broken continuity in
/// this binding window. Neither field substitutes for checking actual evidence.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RuleInput {
    pub binding: BindingScope,
    pub requirement: Requirement,
    pub eligibility: Eligibility,
    pub interrupted: bool,
}

/// An effective change, including changes of origin with the same value.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Change {
    pub phase: Phase,
    pub purpose: Purpose,
    pub before: Effective,
    pub after: Effective,
    pub rules: Vec<RuleImpact>,
}

/// A changed series and all resources using it. No readings or read grants.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Impact {
    pub series: Series,
    pub bindings: Vec<BindingScope>,
    pub changes: Vec<Change>,
    pub retention: Option<retention::Change>,
}

/// Registration metadata only. No producer authority, samples or buffered evidence.
pub struct Channel {
    pub series: Series,
    pub phase: Phase,
    pub bindings: Vec<BindingScope>,
    pub rules: Vec<RuleInput>,
    pub retention: retention::Effective,
}

/// Current policy and registrations from one revision. For a preview, impacts
/// compare that policy to the supplied edit, never to a later read.
pub struct Overview {
    pub settings: Settings,
    pub channels: Vec<Channel>,
    pub impacts: Vec<Impact>,
    pub retention_options: retention::Options,
}

/// A capture administration operation bound to the current Host caller.
pub type Decision<'a, T> = Pin<Box<dyn Future<Output = Result<T, PolicyError>> + Send + 'a>>;

/// The Settings adapter receives only this port on the active installation recorder.
pub trait Administration: Send + Sync {
    /// Read the current policy, optionally validating and previewing a full replacement.
    ///
    /// # Errors
    /// Refuse missing authority, unavailable evidence, or a stale or invalid edit.
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview>;

    /// Reauthorize and persist a complete edit at the owner's effective time.
    ///
    /// # Errors
    /// A preview is not permission to save. Refuse a changed revision or invalid edit.
    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision>;
}

/// A settings refusal leaves the active policy and sampler unchanged.
#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PolicyError {
    #[error(transparent)]
    Access(#[from] IdentityError),
    #[error("capture settings or resource bindings changed")]
    Conflict,
    #[error("a device refers to a missing capture profile")]
    MissingProfile,
    #[error("a capture profile needs a valid name")]
    InvalidName,
    #[error("invalid graph or pre-event bounds")]
    InvalidRetention,
    #[error("the selected device or reading is not registered")]
    UnknownTarget,
    #[error("capture settings could not be verified")]
    Unavailable,
}
