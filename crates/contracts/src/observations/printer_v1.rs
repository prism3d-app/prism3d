//! Narrow, release-bound port for Machines' own printer sensors. Shared
//! meters have their own producers and are never retired by this port.

use std::{future::Future, num::NonZeroU32, pin::Pin, sync::Arc};

use chrono::{DateTime, TimeDelta, Utc};
use uuid::Uuid;

use super::{
    capture_v1::Phase,
    measurements_v1::{
        BindingRevision, BindingScope, Capability, ChannelId, Finite, HistoryGrant, HistorySlice,
        Observation, ObservationId, ReadError, Reading, Series, TimeRange, WriteError,
    },
};
use crate::{
    ids::uuid_id,
    machines::{MachineId, dispatch_v1::MachineBinding},
};

/// Printer channels share one dedicated source namespace. A new connection
/// revision cannot reuse the previous generation, even at the same address.
#[must_use]
pub fn series(
    machine: MachineId,
    revision: BindingRevision,
    capability: Capability,
    channel: ChannelId,
) -> Series {
    let id = Uuid::from(machine);
    let name = format!("prism3d:machines:printer-source:{id}");
    Series {
        source: Uuid::new_v5(&Uuid::NAMESPACE_URL, name.as_bytes()).into(),
        generation: Uuid::from(revision).into(),
        device: id.into(),
        capability,
        channel,
    }
}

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

uuid_id!(
    /// One live polling task, not reusable on reconnect even at the same revision.
    PollSession
);

/// A fully delivered poll prefix, not a graph notification or an archive grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PollReceipt {
    pub session: PollSession,
    pub delivered: u64,
}

/// Machines' release-facing delivery check. Separate from the graph writer:
/// a recorder cannot attest that every poll reached it.
pub trait PollDelivery: Send + Sync {
    /// Wait for accepted work on this exact printer and destination. Compare
    /// receipts around a selection; retry if another poll crossed the read.
    ///
    /// # Errors
    /// Refuse stale sessions, uncertain delivery or any loss since `from`,
    /// including pre-event inputs, even after a later successful poll.
    fn settle(
        &self,
        target: MachineBinding,
        destination: Arc<dyn PrinterGraphs>,
        from: DateTime<Utc>,
    ) -> Reply<'_, PollReceipt, WriteError>;
}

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
