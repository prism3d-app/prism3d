//! Only committed graph changes wake panel readers. The alerts carry no
//! evidence; a lost or coalesced alert is recovered by refetching history.

use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    capture_v1::Phase,
    measurements_v1::{BindingScope, HistoryIssuer, Reading},
    printer_v1::{Input, PrinterGraphs},
};
use tokio::sync::{Notify, broadcast};
use uuid::Uuid;

use super::{
    History, PrinterStatus,
    bindings::{self, Channel},
    channels::{self, Measurement},
};
use crate::{database::Pool, printers::store::Connection};

pub(in crate::printers) struct Observed {
    pub(super) issuer: HistoryIssuer,
    pub(super) port: Arc<dyn PrinterGraphs>,
    // All pollers timestamp on this host. Keep one high-water mark across
    // stop/resume, without retaining a directory of retired machines.
    clock: std::sync::Mutex<Option<DateTime<Utc>>>,
    samples: broadcast::Sender<(Uuid, Uuid)>,
    cleanup: Notify,
}

/// Only queue graph inputs, not a copy of the card, slots or job details.
pub(in crate::printers) struct Poll {
    pub(in crate::printers) at: DateTime<Utc>,
    phase: Option<Phase>,
    down: bool,
    readings: Vec<Measurement>,
}

impl Poll {
    pub(in crate::printers) fn new(status: &PrinterStatus, at: DateTime<Utc>) -> Self {
        let down = status.state == "unavailable";
        let readings = status
            .readings
            .as_ref()
            .filter(|_| !down)
            .map(channels::measurements)
            .unwrap_or_default();
        Self {
            at,
            phase: channels::phase(status),
            down,
            readings,
        }
    }
}

impl History {
    pub(in crate::printers) fn bound(issuer: HistoryIssuer, port: Arc<dyn PrinterGraphs>) -> Self {
        Self {
            observed: Some(Arc::new(Observed {
                issuer,
                port,
                clock: std::sync::Mutex::default(),
                // Match the fleet relay's bounded capacity. Lag means reset.
                samples: broadcast::channel(64).0,
                cleanup: Notify::new(),
            })),
            ..Self::default()
        }
    }

    pub(in crate::printers) fn binding_changed(&self, id: Uuid, revision: Uuid) {
        if let Some(owner) = self.observed() {
            let _ = owner.samples.send((id, revision));
            owner.cleanup.notify_one();
        }
    }

    pub(in crate::printers) fn removed(&self) {
        if let Some(owner) = self.observed() {
            owner.cleanup.notify_one();
        }
    }
}

impl Observed {
    pub(in crate::printers) fn offered_through(&self) -> Option<DateTime<Utc>> {
        *self.clock.lock().expect("printer poll clock")
    }

    pub(in crate::printers) fn note_offer(&self, at: DateTime<Utc>) {
        let mut high = self.clock.lock().expect("printer poll clock");
        *high = (*high).max(Some(at));
    }

    pub(in crate::printers) fn delivers_to(&self, port: &Arc<dyn PrinterGraphs>) -> bool {
        Arc::ptr_eq(&self.port, port)
    }

    pub(in crate::printers) fn subscribe(&self) -> broadcast::Receiver<(Uuid, Uuid)> {
        self.samples.subscribe()
    }

    /// The session worker holds this printer's fence through the last commit.
    /// No transaction spans the two owner databases.
    /// Delivery is independent of graph visibility. Finish the other channels
    /// and invalidate changed panels even if one channel was refused.
    pub(in crate::printers) async fn submit(
        &self,
        pool: &Pool,
        printer: &Connection,
        poll: Poll,
    ) -> bool {
        let Poll {
            at,
            phase,
            down,
            readings,
        } = poll;
        let (scopes, mut changed) = match scopes(pool, printer, at, &readings).await {
            Ok(Some(scopes)) => scopes,
            Ok(None) => return false,
            Err(error) => {
                tracing::warn!(printer = %printer.id, %error, "could not bind printer history");
                return false;
            }
        };
        // One immutable poll identity, independently scoped by series.
        let id = Uuid::new_v4().into();
        let mut delivered = true;
        for scope in scopes {
            let reading = if down {
                Some(Reading::Unavailable)
            } else {
                unique(&readings, scope)
            };
            let input = Input {
                scope,
                at,
                phase,
                reading,
                id,
            };
            match self.port.observe(input).await {
                Ok(visible) => changed |= visible,
                Err(error) => {
                    delivered = false;
                    tracing::warn!(printer = %printer.id, %error, "could not capture printer history");
                }
            }
        }
        if changed {
            let _ = self.samples.send((printer.id, printer.revision));
        }
        delivered
    }

    /// Retired mappings survive process exit and refused cleanup. Acknowledge
    /// each one only after its exact owner binding is closed.
    pub(in crate::printers) async fn maintain(&self, pool: &Pool) {
        // A missed wake or a failed handoff must not require another edit.
        const RETRY: Duration = Duration::from_secs(60);
        let mut retry = tokio::time::interval(RETRY);
        retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = self.cleanup.notified() => (),
                _ = retry.tick() => (),
            }
            if let Err(error) = self.retire(pool).await {
                tracing::warn!(%error, "could not reconcile retired printer bindings");
            }
        }
    }

    async fn retire(&self, pool: &Pool) -> sqlx::Result<()> {
        for scope in bindings::stale(pool).await? {
            match self.port.retire(scope, Utc::now()).await {
                Ok(()) => bindings::forget(pool, scope).await?,
                Err(error) => tracing::warn!(%error, "could not retire printer history"),
            }
        }
        Ok(())
    }
}

async fn scopes(
    pool: &Pool,
    printer: &Connection,
    at: DateTime<Utc>,
    readings: &[Measurement],
) -> sqlx::Result<Option<(Vec<BindingScope>, bool)>> {
    let channels: Vec<_> = readings
        .iter()
        .map(|r| Channel {
            key: &r.key,
            capability: r.capability,
            channel: r.channel,
        })
        .collect();
    bindings::poll(pool, printer, at, &channels).await
}

fn unique(readings: &[Measurement], scope: BindingScope) -> Option<Reading> {
    let mut matches = readings
        .iter()
        .filter(|r| r.channel == scope.series.channel && r.capability == scope.series.capability);
    let reading = matches.next()?.reading;
    matches.next().is_none().then_some(reading)
}

#[cfg(test)]
mod tests;
