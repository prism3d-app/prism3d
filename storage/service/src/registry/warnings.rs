//! Storage owns the lifetime of a warning. Host owns the attempt for each
//! (action, destination) and is the only component that talks to providers.

use std::sync::Arc;
use std::time::Duration;

use futures_util::{StreamExt, stream};
use prism3d_contracts::host::notifications_v1::{
    ActionId, Content, Destination, Grant, Notifications, Receipt,
};
use prism3d_contracts::storage::objects_v1::LocationId;
use prism3d_contracts::storage::warnings_v1::{WarningSource, WarningState};
use tokio::time::timeout;
use uuid::Uuid;

use super::{LocalRegistry, store::Episodes};

// Give the Host's ten-second send and Storage verification room to complete,
// without letting a stuck peer starve later destinations indefinitely.
const WAIT: Duration = Duration::from_secs(20);
const PARALLEL: usize = 4;
// Capacity checks can probe remote buckets. Never catch up missed ticks.
const INTERVAL: Duration = Duration::from_secs(60);

/// Release-owned background task. Do not run under admission or snapshot locks.
pub struct WarningWorker {
    registry: Arc<LocalRegistry>,
    source: Arc<dyn WarningSource>,
    host: Arc<dyn Notifications>,
    grant: Grant,
}

#[derive(Clone, Copy)]
enum Alert {
    Low(ActionId),
    Unavailable(ActionId),
}

impl Episodes {
    fn observe(&mut self, state: WarningState) -> Option<Alert> {
        if state != WarningState::Unavailable {
            self.unavailable_action = None;
        }
        match state {
            WarningState::Unavailable => {
                // An outage isn't evidence that the low-space condition cleared.
                let id = self.unavailable_action.get_or_insert_with(Uuid::new_v4);
                Some(Alert::Unavailable((*id).into()))
            }
            WarningState::Low => {
                let id = self.low_space_action.get_or_insert_with(Uuid::new_v4);
                Some(Alert::Low((*id).into()))
            }
            WarningState::Disabled | WarningState::AboveThreshold => {
                self.low_space_action = None;
                None
            }
            WarningState::NoLimit => None,
        }
    }
}

impl WarningWorker {
    /// Bind one installed registry to a Storage-scoped Host notification port.
    #[must_use]
    pub fn new(registry: Arc<LocalRegistry>, host: Arc<dyn Notifications>, grant: Grant) -> Self {
        Self {
            source: registry.warning_source(),
            registry,
            host,
            grant,
        }
    }

    /// Sample immediately and then once per minute after the previous pass.
    pub async fn run(self) {
        loop {
            self.sweep().await;
            tokio::time::sleep(INTERVAL).await;
        }
    }

    /// Check each enrolled location independently. A failed read is not a
    /// recovery. Fresh samples can resume an interrupted fan-out after restart.
    pub async fn sweep(&self) {
        let Ok(Ok(locations)) = timeout(WAIT, self.source.destinations()).await else {
            tracing::warn!("cannot list Storage locations for warnings");
            return;
        };
        let targets = timeout(WAIT, self.host.destinations(&self.grant))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        for location in locations {
            let Ok(Some((alert, episodes))) = timeout(WAIT, self.check(location)).await else {
                continue;
            };
            stream::iter(targets.iter().copied())
                .for_each_concurrent(PARALLEL, |target| {
                    self.notify(location, episodes, alert, target)
                })
                .await;
        }
    }

    async fn check(&self, location: LocationId) -> Option<(Alert, Episodes)> {
        let store = &self.registry.store;
        let previous = store.episodes(location).await.ok()?;
        let sample = self.source.sample(location).await.ok()?;
        let mut next = previous;
        let alert = next.observe(sample.state);
        if next != previous {
            next = store.save_episodes(location, next).await.ok()?;
        }
        Some((alert?, next))
    }

    async fn notify(
        &self,
        location: LocationId,
        episodes: Episodes,
        alert: Alert,
        target: Destination,
    ) {
        let (action, content) = match alert {
            Alert::Low(id) => (id, Content::LowSpace),
            Alert::Unavailable(id) => (id, Content::StorageUnavailable),
        };
        // Only a confirmed absence for this still-active episode permits a
        // claim. Never retry failed or uncertain attempts, or retarget a
        // receipt after a destination revision changed.
        let lookup = self.host.receipt(&self.grant, action, target);
        if !matches!(timeout(WAIT, lookup).await, Ok(Ok(None))) {
            return;
        }
        // Receipt lookup or a previous delivery can span an Admin edit,
        // removal or recovery. Recheck before handing off, without a writer.
        let current = self.registry.store.episodes(location);
        if !matches!(timeout(WAIT, current).await, Ok(Ok(saved)) if saved == episodes) {
            return;
        }
        let send = self.host.deliver(&self.grant, action, target, content);
        if !matches!(timeout(WAIT, send).await, Ok(Ok(Receipt::Delivered))) {
            tracing::warn!("Storage warning delivery not confirmed");
        }
    }
}
