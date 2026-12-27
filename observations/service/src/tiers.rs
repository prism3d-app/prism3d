//! Persisted per-series schedules with a release fallback. Resolution is a
//! read-time choice; only an explicit expiry tick advances the durable floor.

use std::num::NonZeroU32;

use chrono::{DateTime, DurationRound, TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{
    BindingScope, Finite, HistoryAccess, HistoryGrant, HistoryReader, HistorySlice, Latest,
    Observation, ReadError, TimeRange, WriteError,
};

use crate::{GraphBinding, Observations, Reader};
pub use prism3d_contracts::observations::capture_v1::graph::{AgeTier, GraphPolicy, PolicyError};

/// Graph and metadata from one authorized snapshot, before any client formatting.
#[derive(Clone, Debug, PartialEq)]
pub struct TieredHistory {
    /// Bounded display with statistics from every covered measurement.
    pub slice: HistorySlice,
    /// Measured sum, absent if empty or the total exceeds finite representation.
    pub sum: Option<Finite>,
    /// Coarsest applied age bucket before display reduction; `None` means raw.
    pub resolution: Option<TimeDelta>,
    /// Last exact evidence in the requested interval, including outages.
    pub latest: Option<Observation>,
    /// Last measured value in the interval, not a claim of availability.
    pub last_value: Option<Finite>,
}

/// History port bound to one registered resource owner's verifier.
pub struct TieredReader(Reader);

/// One series' resolved policy and clock sample for a graph read.
pub struct TieredRange<'a> {
    reader: &'a TieredReader,
    ages: Ages<'a>,
}

impl Observations {
    /// Register an opt-in graph reader without changing the v1 history port.
    #[must_use]
    pub fn tiered_reader(&self, access: HistoryAccess) -> TieredReader {
        TieredReader(Reader {
            store: self.store.clone(),
            access,
        })
    }

    /// Apply current settings (or the supplied fallback) on the release's maintenance schedule. Returns
    /// true only when this tick advanced the binding's committed boundary.
    ///
    /// # Errors
    /// Returns `Unavailable` when the boundary cannot be verified or committed.
    pub async fn tick_expiry(
        &self,
        binding: GraphBinding,
        fallback: &GraphPolicy,
        now: DateTime<Utc>,
    ) -> Result<bool, WriteError> {
        let changed = self.store.tick_expiry(binding, fallback, now).await?;
        if changed {
            let _ = self.graph_notices.send(binding);
        }
        Ok(changed)
    }
}

impl TieredReader {
    /// Fix the fallback and clock independently of the requested graph interval.
    #[must_use]
    pub fn at<'a>(&'a self, policy: &'a GraphPolicy, now: DateTime<Utc>) -> TieredRange<'a> {
        TieredRange {
            reader: self,
            ages: Ages { policy, now },
        }
    }

    /// Read exact current evidence in the grant, never a graph mean.
    ///
    /// # Errors
    /// Refuses invalid grants and unavailable history.
    pub async fn latest(&self, grant: &HistoryGrant) -> Result<Latest, ReadError> {
        self.0.latest(grant).await
    }

    pub(crate) fn scope(
        &self,
        grant: &HistoryGrant,
        range: TimeRange,
    ) -> Result<BindingScope, ReadError> {
        self.0.access.authorize_range(grant, range)
    }
}

impl TieredRange<'_> {
    /// Read one authorized interval. The budget includes points and gaps.
    ///
    /// # Errors
    /// Refuses invalid grants, unavailable evidence and unrepresentable budgets.
    pub async fn range(
        &self,
        grant: &HistoryGrant,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Result<TieredHistory, ReadError> {
        let scope = self.reader.scope(grant, range)?;
        self.reader
            .0
            .store
            .range(scope, range, budget, Some(self.ages))
            .await
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Ages<'a> {
    pub(crate) policy: &'a GraphPolicy,
    pub(crate) now: DateTime<Utc>,
}

impl Ages<'_> {
    /// Never clip an aligned bucket into a different interval. If any edge
    /// cuts through it, use the original rows at their captured resolution.
    pub(crate) fn bucket(self, at: DateTime<Utc>, covered: TimeRange) -> Option<TimeRange> {
        let tiers = self.policy.tiers();
        let cutoff = |tier: &AgeTier| self.now.checked_sub_signed(tier.after);
        let index = tiers.partition_point(|tier| cutoff(tier).is_some_and(|end| at < end));
        let tier = tiers.get(index.checked_sub(1)?)?;
        // Chrono's UTC grid cannot represent every possible timestamp in
        // nanoseconds. Keep such evidence (including leap seconds) exact.
        if at.timestamp_subsec_nanos() >= 1_000_000_000 {
            return None;
        }
        let Ok(start) = at.duration_trunc(tier.resolution) else {
            return None;
        };
        let end = start.checked_add_signed(tier.resolution)?;
        if start < covered.start()
            || end > covered.end()
            || end > cutoff(tier)?
            || tiers
                .get(index)
                .and_then(cutoff)
                .is_some_and(|older| start < older)
        {
            return None;
        }
        TimeRange::new(start, end)
    }
}
