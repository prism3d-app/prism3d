//! Narrow, release-bound port for Machines' own printer sensors. Shared
//! meters have their own producers and are never retired by this port.

use std::{future::Future, num::NonZeroU32, pin::Pin};

use chrono::{DateTime, TimeDelta, Utc};

use super::{
    capture_v1::Phase,
    measurements_v1::{
        BindingScope, Finite, HistoryGrant, HistorySlice, Observation, ObservationId, ReadError,
        Reading, TimeRange, WriteError,
    },
};

mod series;
pub use series::series;

/// A channel in a fresh poll. Missing data may change the capture phase
/// without submitting a reading. Only an explicit outage is `Unavailable`.
#[derive(Clone, Copy, Debug)]
pub struct Input {
    pub scope: BindingScope,
    pub at: DateTime<Utc>,
    pub id: ObservationId,
    pub phase: Option<Phase>,
    pub reading: Option<Reading>,
}

/// Graph and exact latest evidence from the same authorized snapshot.
#[derive(Debug)]
pub struct Graph {
    pub slice: HistorySlice,
    pub latest: Option<Observation>,
    /// Most recent measured value, never the mean of a display bucket.
    pub last_value: Option<Finite>,
    /// Coarsest age tier used, before any additional display reduction.
    pub resolution: Option<TimeDelta>,
}

/// A call scoped to the registered adapter.
pub type Reply<'a, T, E> = Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'a>>;

/// Only the trusted Machines owner may drive these printer bindings. It
/// orders edits and removal against polls and checks permission on reads.
pub trait PrinterGraphs: Send + Sync {
    /// Return true only after a visible graph change has committed.
    ///
    /// # Errors
    /// Reject stale bindings and unavailable or conflicting evidence.
    fn observe(&self, input: Input) -> Reply<'_, bool, WriteError>;

    /// Close an obsolete binding. Retry the same scope until acknowledged.
    ///
    /// # Errors
    /// Reject mismatched resources or unavailable storage.
    fn retire(&self, scope: BindingScope, at: DateTime<Utc>) -> Reply<'_, (), WriteError>;

    /// Read one authorized interval, including any gaps and age resolution.
    ///
    /// # Errors
    /// Refuse invalid grants, unrepresentable ranges and failed reads.
    fn graph<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Reply<'a, Graph, ReadError>;
}
