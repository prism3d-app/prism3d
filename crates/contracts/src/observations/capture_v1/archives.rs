//! Optional session selection. A rule narrows already authorized evidence;
//! it never supplies the actual binding interval or a publication grant.

use std::{
    collections::HashSet,
    num::{NonZeroU16, NonZeroU32},
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Configuration, Device, PolicyError, ProfileId, Revision, Settings};
use crate::{
    host::identity_v1::Caller,
    observations::measurements_v1::{BindingScope, Capability, Resource, Series},
    storage::objects_v1::policies::{Choice, PolicyRef},
};

/// One work budget per attempt, including the selected prefix. The measured
/// long-print fixture uses 431,048 records. Neither bound is a default.
pub const MAX_RECORDS: u32 = 524_288;
pub const MAX_CHANNELS: usize = 64;

/// A terminal outcome, independent of publication success.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Succeeded,
    Failed,
    Interrupted,
}

/// Exact record owner; a shared series can feed more than one resource.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Machine(Uuid),
    Place(Uuid),
}

impl From<Resource> for Target {
    fn from(resource: Resource) -> Self {
        match resource {
            Resource::Machine(id) => Self::Machine(id.into()),
            Resource::Place(id) => Self::Place(id.into()),
        }
    }
}

/// Only these roles can be supplied by the print and drying selectors.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reading {
    Temperature,
    FanSpeed,
    Power,
    Energy,
}

/// Identity, not a label, provider locator or permission to use the series.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Channel {
    pub source: Uuid,
    pub generation: Uuid,
    pub device: Uuid,
    pub channel: Uuid,
    pub capability: Reading,
    pub revision: Uuid,
}

impl Channel {
    /// Return only the channels the corresponding session owner can attest.
    #[must_use]
    pub fn for_scope(scope: BindingScope) -> Option<Self> {
        let Series {
            source,
            generation,
            device,
            channel,
            capability,
        } = scope.series;
        let capability = match (scope.resource, capability) {
            (Resource::Machine(_), Capability::Temperature) => Reading::Temperature,
            (Resource::Machine(_), Capability::FanSpeed) => Reading::FanSpeed,
            (Resource::Place(_), Capability::Power) => Reading::Power,
            (Resource::Place(_), Capability::Energy) => Reading::Energy,
            _ => return None,
        };
        Some(Self {
            source: source.into(),
            generation: generation.into(),
            device: device.into(),
            channel: channel.into(),
            capability,
            revision: scope.revision.into(),
        })
    }

    /// Assignment key, including the producer generation.
    #[must_use]
    pub fn device(self) -> Device {
        Device {
            source: self.source.into(),
            generation: self.generation.into(),
            device: self.device.into(),
        }
    }
}

/// One selection per target. Assignment is independent of editing the
/// profile: removing it makes the selection dormant, not transferable.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub profile: ProfileId,
    pub target: Target,
    pub channels: Vec<Channel>,
    pub outcomes: Vec<Outcome>,
    /// Explicit null means no automatic expiry. Omission is not consent.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub retention_days: Option<NonZeroU16>,
    pub max_records: NonZeroU32,
    pub policy: PolicyRef,
}

impl Rule {
    /// A multi-device selection requires the same profile on every input.
    /// Never silently drop a meter to make a different assignment fit.
    #[must_use]
    pub fn assigned(&self, config: &Configuration) -> bool {
        self.channels
            .iter()
            .all(|c| config.assignments.get(&c.device()) == Some(&self.profile))
    }

    /// Structural check shared by edits and durable recovery.
    ///
    /// # Errors
    /// Refuse empty, repeated, inapplicable or oversized choices.
    pub fn validate(&self) -> Result<(), PolicyError> {
        if !self.policy.is_complete()
            || self.max_records.get() > MAX_RECORDS
            || !(1..=MAX_CHANNELS).contains(&self.channels.len())
            || self.outcomes.is_empty()
            || self.outcomes.iter().collect::<HashSet<_>>().len() != self.outcomes.len()
            || self.channels.iter().collect::<HashSet<_>>().len() != self.channels.len()
            || !self.applicable()
        {
            return Err(PolicyError::UnknownTarget);
        }
        Ok(())
    }

    fn applicable(&self) -> bool {
        match self.target {
            Target::Machine(_) => self
                .channels
                .iter()
                .all(|c| matches!(c.capability, Reading::Temperature | Reading::FanSpeed)),
            Target::Place(_) => {
                !self.outcomes.contains(&Outcome::Failed)
                    && self
                        .channels
                        .iter()
                        .all(|c| matches!(c.capability, Reading::Power | Reading::Energy))
            }
        }
    }
}

/// A single edit against the schedule's original revision. An older editor
/// omits `archives`; only an explicit empty list removes all selections.
pub struct Edit {
    pub settings: Settings,
    pub archives: Option<Vec<Rule>>,
}

/// Schedule, archive rules and registration metadata at one revision.
pub struct Overview {
    pub capture: super::Overview,
    pub archives: Vec<Rule>,
    pub policies: Option<Vec<Choice>>,
}

/// No Storage error or deployment identifier crosses this boundary.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Capture(#[from] PolicyError),
    #[error("the selected archive policy is not available")]
    PolicyUnavailable,
}

/// Result of an archive-aware edit or inspection.
pub type Decision<'a, T> = std::pin::Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// Optional extension of capture administration. The original schedule
/// port can still edit the same recorder without supplying archive rules.
pub trait Administration: Send + Sync {
    /// Read, or validate and preview without changing the recorder.
    fn review<'a>(&'a self, caller: &'a Caller, edit: Option<&'a Edit>) -> Decision<'a, Overview>;

    /// Recheck the exact approvals and commit both parts together.
    fn replace<'a>(&'a self, caller: &'a Caller, edit: Edit) -> Decision<'a, Revision>;
}
