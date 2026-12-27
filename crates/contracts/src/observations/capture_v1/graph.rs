//! The same validated schedule drives graph projection and maintenance.

use chrono::TimeDelta;
use serde::{Deserialize, Serialize, Serializer};

/// Limit work per series when one shared profile applies to a whole fleet.
pub const MAX_TIERS: usize = 32;

/// Aggregate complete UTC buckets strictly older than the configured age.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct AgeTier {
    /// Keep newer evidence at the preceding resolution (initially raw).
    #[serde(rename = "after_seconds", serialize_with = "seconds")]
    pub after: TimeDelta,
    /// Bucket width, aligned to the Unix epoch.
    #[serde(rename = "bucket_seconds", serialize_with = "seconds")]
    pub resolution: TimeDelta,
}

/// Validated resolution and expiry settings for one graph.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Schedule")]
pub struct GraphPolicy {
    tiers: Vec<AgeTier>,
    #[serde(rename = "retain_seconds", serialize_with = "retention")]
    retain: Option<TimeDelta>,
}

// Trusted release policies can have fractional seconds. Editable and stored
// choices are always whole seconds; never round a release policy into one.
fn seconds<S: Serializer>(span: &TimeDelta, s: S) -> Result<S::Ok, S::Error> {
    if span.subsec_nanos() == 0 {
        s.serialize_i64(span.num_seconds())
    } else {
        s.serialize_f64(span.as_seconds_f64())
    }
}

fn retention<S: Serializer>(span: &Option<TimeDelta>, s: S) -> Result<S::Ok, S::Error> {
    match span {
        Some(value) => seconds(value, s),
        None => s.serialize_none(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Schedule {
    tiers: Vec<Tier>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    retain_seconds: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Tier {
    after_seconds: u32,
    bucket_seconds: u32,
}

impl TryFrom<Schedule> for GraphPolicy {
    type Error = PolicyError;

    fn try_from(schedule: Schedule) -> Result<Self, Self::Error> {
        let span = |n: u32| TimeDelta::seconds(n.into());
        let tiers = schedule
            .tiers
            .into_iter()
            .map(|tier| AgeTier {
                after: span(tier.after_seconds),
                resolution: span(tier.bucket_seconds),
            })
            .collect();
        Self::new(tiers, schedule.retain_seconds.map(span))
    }
}

/// An invalid schedule is never interpreted as permission to expire history.
#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PolicyError {
    /// Tier transitions must move forward in age.
    #[error("tier ages must be nonnegative and strictly increasing")]
    Age,
    /// Each enabled tier must be coarser than the last.
    #[error("bucket widths must be positive, increasing and representable in nanoseconds")]
    Resolution,
    /// Expiry must leave room for all configured tiers.
    #[error("retention must be positive and longer than the last tier age")]
    Retention,
}

impl GraphPolicy {
    /// Configure youngest first. An empty list keeps captured resolution;
    /// `None` disables scheduled expiry without reopening previously expired data.
    ///
    /// # Errors
    /// Rejects ill-ordered ages or resolutions and invalid expiry horizons.
    pub fn new(tiers: Vec<AgeTier>, retain: Option<TimeDelta>) -> Result<Self, PolicyError> {
        let mut previous = None;
        let mut width = TimeDelta::zero();
        for tier in &tiers {
            if tier.after < TimeDelta::zero() || previous.is_some_and(|age| tier.after <= age) {
                return Err(PolicyError::Age);
            }
            if tier.resolution <= width || tier.resolution.num_nanoseconds().is_none() {
                return Err(PolicyError::Resolution);
            }
            previous = Some(tier.after);
            width = tier.resolution;
        }
        if retain.is_some_and(|age| age <= previous.unwrap_or_default()) {
            return Err(PolicyError::Retention);
        }
        Ok(Self { tiers, retain })
    }

    /// Return the expiry horizon, if the release needs to schedule maintenance.
    #[must_use]
    pub fn retention(&self) -> Option<TimeDelta> {
        self.retain
    }

    /// Youngest first, in increasing bucket widths.
    #[must_use]
    pub fn tiers(&self) -> &[AgeTier] {
        &self.tiers
    }

    pub(super) fn editable(&self) -> bool {
        let fits =
            |span: TimeDelta| span.subsec_nanos() == 0 && u32::try_from(span.num_seconds()).is_ok();
        self.tiers.len() <= MAX_TIERS
            && self.retain.is_none_or(fits)
            && self
                .tiers
                .iter()
                .all(|t| fits(t.after) && fits(t.resolution))
    }
}
