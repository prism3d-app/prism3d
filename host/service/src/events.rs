//! Release-local wake-ups for durable reads. No fact payloads, command ports
//! or router checkpoints. Only the release sees the owner's unfiltered feed.

use std::time::Duration;

use prism3d_contracts::observations::{
    dryer_inputs_v1::{DryerInputAccess, DryerInputBinding, DryerInputGrant, DryerReplayError},
    measurements_v1::{HistoryAccess, HistoryGrant, ReadError, ReadPurpose, Series},
};
use tokio::sync::{broadcast, watch};
use tokio::time::{self, Interval, MissedTickBehavior};

// Keep the existing Machines–Filament reconciliation interval. The clock
// runs independently of hints, including a stream of unrelated changes.
const RECONCILE: Duration = Duration::from_secs(2);

/// Why the consumer should re-read its owner. None of these implies a fact
/// exists, establishes continuity or grants permission to read it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Wake {
    Startup,
    Changed,
    Lagged,
    /// The installed producer stopped. Continue periodic recovery reads.
    Disconnected,
    Periodic,
}

/// A release registration, not a public bus. Pair the owner's bounded
/// subscription with a dedicated verifier; keep both on the trusted side.
/// Issue separate grants for the actual owner reads.
pub struct Topics<K, A> {
    receiver: broadcast::Receiver<K>,
    access: A,
}

impl<K, A> Topics<K, A> {
    /// Register before any initial read. Omit this port entirely for an
    /// uninstalled producer; a failed registration is not an omission.
    #[must_use]
    pub fn new(receiver: broadcast::Receiver<K>, access: A) -> Self {
        Self { receiver, access }
    }
}

impl Topics<Series, HistoryAccess> {
    /// Follow only the series selected by the registered domain owner.
    ///
    /// # Errors
    /// Rejects another registration or a graph-only grant.
    pub fn measurements(&self, grant: &HistoryGrant) -> Result<Subscription, ReadError> {
        let scope = self.access.authorize(grant, ReadPurpose::Recovery)?;
        Ok(Subscription::new(Source::Measurements(
            self.receiver.resubscribe(),
            scope.series,
        )))
    }
}

impl Topics<DryerInputBinding, DryerInputAccess> {
    /// Follow one Filament detector assignment, including both meter revisions.
    ///
    /// # Errors
    /// Rejects a grant from any other detector registration.
    pub fn dryer(&self, grant: &DryerInputGrant) -> Result<Subscription, DryerReplayError> {
        let binding = self.access.authorize(grant)?.scope().binding();
        Ok(Subscription::new(Source::Dryer(
            self.receiver.resubscribe(),
            binding,
        )))
    }
}

enum Source {
    Materials(watch::Receiver<()>),
    Measurements(broadcast::Receiver<Series>, Series),
    Dryer(broadcast::Receiver<DryerInputBinding>, DryerInputBinding),
}

/// One serial consumer. Drop it on revocation or rebinding. The owner must
/// recheck the current grant and binding at each read and local commit.
#[must_use]
pub struct Subscription {
    source: Option<Source>,
    poll: Interval,
    startup: bool,
}

impl Subscription {
    /// The release gives the coalescing Machines signal only to the Filament
    /// receiver holding its materials and usage ports.
    pub fn materials(receiver: watch::Receiver<()>) -> Self {
        Self::new(Source::Materials(receiver))
    }

    fn new(source: Source) -> Self {
        let mut poll = time::interval(RECONCILE);
        poll.set_missed_tick_behavior(MissedTickBehavior::Delay);
        poll.reset();
        Self {
            source: Some(source),
            poll,
            startup: true,
        }
    }

    /// Start immediately, then wait for a hint or reconciliation deadline.
    /// Always drain the authorized owner from the last committed cursor,
    /// including after lag, closure or a previous read failure.
    pub async fn wake(&mut self) -> Wake {
        if std::mem::take(&mut self.startup) {
            return Wake::Startup;
        }
        let Some(source) = &mut self.source else {
            self.poll.tick().await;
            return Wake::Periodic;
        };
        let wake = tokio::select! {
            biased;
            _ = self.poll.tick() => Wake::Periodic,
            wake = source.receive() => wake,
        };
        if wake == Wake::Disconnected {
            // A closed receiver is always ready and would otherwise spin.
            self.source = None;
        }
        wake
    }
}

impl Source {
    async fn receive(&mut self) -> Wake {
        match self {
            Self::Materials(rx) => match rx.changed().await {
                Ok(()) => Wake::Changed,
                Err(_) => Wake::Disconnected,
            },
            Self::Measurements(rx, series) => matching(rx, series).await,
            Self::Dryer(rx, binding) => matching(rx, binding).await,
        }
    }
}

async fn matching<K: Clone + Eq>(rx: &mut broadcast::Receiver<K>, key: &K) -> Wake {
    loop {
        match rx.recv().await {
            Ok(hint) if hint != *key => continue,
            Ok(_) => return Wake::Changed,
            Err(broadcast::error::RecvError::Closed) => return Wake::Disconnected,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // Re-subscribe before the read. Its snapshot covers the old
                // backlog; commits racing the read can still wake us again.
                *rx = rx.resubscribe();
                return Wake::Lagged;
            }
        }
    }
}
