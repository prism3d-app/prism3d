//! Independent limits for the graph and volatile prefix, not sampling modes.

use std::{collections::HashMap, num::NonZeroU16};

use serde::{Deserialize, Deserializer, Serialize};

use super::{
    Configuration, Device, Origin, PolicyError, ProfileId,
    graph::{GraphPolicy, MAX_TIERS},
    keys::{DeviceKey, SeriesKey},
};
use crate::observations::measurements_v1::Series;

/// Match the session selector's maximum authorized prefix of one hour.
pub const MAX_PRE_EVENT_SECONDS: u16 = 3600;

/// Hard bounds, never defaults or a promise of continuous coverage.
#[derive(Serialize)]
pub struct Options {
    pub max_records: NonZeroU16,
    pub max_tiers: usize,
    pub max_graph_seconds: u32,
    pub max_pre_event_seconds: u16,
}

impl Options {
    /// Use the live recorder's memory bound.
    #[must_use]
    pub fn new(max_records: NonZeroU16) -> Self {
        Self {
            max_records,
            max_tiers: MAX_TIERS,
            max_graph_seconds: u32::MAX,
            max_pre_event_seconds: MAX_PRE_EVENT_SECONDS,
        }
    }
}

/// Both bounds apply to each series independently.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Buffer {
    pub seconds: NonZeroU16,
    pub max_records: NonZeroU16,
}

/// Scope of one sparse retention entry.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Workshop,
    Profile(ProfileId),
    Device(DeviceKey),
    Series(SeriesKey),
}

/// Absence means inherit. Explicit null is not a request to delete.
pub fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// Each setting inherits independently; a graph schedule is atomic so a
/// change at another layer cannot put expiry before the last tier.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub target: Target,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub graph: Option<GraphPolicy>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_event: Option<Buffer>,
}

/// Keep wire order while resolving shared profiles without scanning the fleet.
#[derive(Clone, Debug, Default, Eq, PartialEq, Deserialize)]
#[serde(try_from = "Vec<Rule>")]
pub struct Rules {
    entries: Vec<Rule>,
    index: HashMap<Target, usize>,
}

impl Serialize for Rules {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.entries.serialize(serializer)
    }
}

impl TryFrom<Vec<Rule>> for Rules {
    type Error = PolicyError;

    fn try_from(entries: Vec<Rule>) -> Result<Self, Self::Error> {
        let mut index = HashMap::new();
        for (i, rule) in entries.iter().enumerate() {
            if rule.graph.is_none() && rule.pre_event.is_none()
                || rule.graph.as_ref().is_some_and(|g| !g.editable())
                || rule
                    .pre_event
                    .is_some_and(|b| b.seconds.get() > MAX_PRE_EVENT_SECONDS)
                || index.insert(rule.target, i).is_some()
            {
                return Err(PolicyError::InvalidRetention);
            }
        }
        Ok(Self { entries, index })
    }
}

impl Rules {
    /// All explicit choices, including inactive devices.
    #[must_use]
    pub fn entries(&self) -> &[Rule] {
        &self.entries
    }

    /// Whether all choices inherit release bounds.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// One explicit choice, without inheritance.
    #[must_use]
    pub fn get(&self, target: Target) -> Option<&Rule> {
        self.entries.get(*self.index.get(&target)?)
    }
}

impl Configuration {
    /// Most specific first. Each independent setting takes its first match.
    pub fn retention_layers(&self, series: Series) -> impl Iterator<Item = (Origin, &Rule)> {
        let device = Device::from(series);
        let profile = self.assignments.get(&device).copied();
        [
            Some((Origin::Series, Target::Series(series.into()))),
            Some((Origin::Device, Target::Device(device.into()))),
            profile.map(|id| (Origin::Profile(id), Target::Profile(id))),
            Some((Origin::Workshop, Target::Workshop)),
        ]
        .into_iter()
        .flatten()
        .filter_map(|(origin, target)| Some((origin, self.retention.get(target)?)))
    }
}

/// Actual resolution and expiry, including trusted release fallbacks.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Graph {
    pub origin: Origin,
    #[serde(flatten)]
    pub policy: GraphPolicy,
}

/// Effective per-series buffer limits and their source.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct Window {
    pub origin: Origin,
    #[serde(flatten)]
    pub bounds: Buffer,
}

/// The bounds that apply if sampling is enabled for the respective purpose.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Effective {
    pub graph: Graph,
    pub pre_event: Window,
}

/// Includes origin-only changes.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Change {
    pub before: Effective,
    pub after: Effective,
}
