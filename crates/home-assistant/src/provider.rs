//! Host-side, release-wired capability adapter. Discovery and refresh are
//! serialized, but no source transaction spans an outside discovery request.

mod choices;
mod fence;
mod readings;
#[cfg(test)]
mod tests;

use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Catalog, DeviceError, Endpoint, Freshness, Operation, Provider, Sample, SourceHold,
            SwitchCommand, SwitchOutcome, SwitchState, Target,
        },
    },
    observations::measurements_v1::SourceGeneration,
};
use prism3d_host_db::{Pool, Transaction};
use prism3d_identity::ingress::Ingress;
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::{Instant, timeout, timeout_at},
};

pub use self::choices::PowerChoices;
use self::{fence::Reservation, readings::Live};
use crate::{
    client::{
        self,
        registry::{Failure, Snapshot},
    },
    store::{self, SavedConnection},
};

// Match the Host source wait and limit the entire command (including
// authentication, final ownership check and receipt) to one socket deadline.
const SOURCE_WAIT: Duration = Duration::from_secs(5);
const CONTROL_WAIT: Duration = Duration::from_secs(10);
type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

pub use readings::DevicePoll;

/// Share one instance per Host source between all registered device ports.
/// Host owns the namespace generation across reconnects and token rotation.
pub struct HomeAssistantDevices {
    pool: Pool,
    supervisor: Option<Ingress>,
    provisioned: Option<SourceGeneration>,
    clock: Clock,
    probe: Mutex<()>,
    reservation: Mutex<std::sync::Weak<Reservation>>,
    live: Arc<Mutex<Live>>,
}

impl HomeAssistantDevices {
    /// Drive observation age in the loopback fixture, not wire deadlines.
    #[cfg(feature = "power-fixture")]
    #[must_use]
    pub fn with_fixture_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }

    /// Manual connection without an externally provisioned generation.
    /// Use `manual` with a new generation after an uncertain restore.
    #[must_use]
    pub fn installed(pool: Pool) -> Self {
        Self {
            pool,
            supervisor: None,
            provisioned: None,
            clock: Arc::new(Utc::now),
            probe: Mutex::new(()),
            reservation: Mutex::default(),
            live: Arc::default(),
        }
    }

    /// Optional local configuration with an explicit namespace generation.
    #[must_use]
    pub fn manual(pool: Pool, generation: SourceGeneration) -> Self {
        Self {
            provisioned: Some(generation),
            ..Self::installed(pool)
        }
    }

    /// The App uses the provisioned source and fixed Core proxy only.
    /// This does not verify or establish a person's ingress session.
    #[must_use]
    pub fn supervisor(pool: Pool, generation: SourceGeneration, ingress: Ingress) -> Self {
        Self {
            supervisor: Some(ingress),
            ..Self::manual(pool, generation)
        }
    }

    fn generation(&self, saved: &SavedConnection) -> SourceGeneration {
        // Host changes the source UUID on replacement, not credential rotation.
        self.provisioned.unwrap_or_else(|| {
            uuid::Uuid::new_v5(
                &saved.source_id,
                b"prism3d/home-assistant/initial-generation/v1",
            )
            .into()
        })
    }

    /// Poll from the Host refresh owner, including after disconnect. This
    /// never retries a command or treats a failed configuration as absent.
    ///
    /// # Errors
    /// Returns a source, registry or transport failure; on a failed poll the
    /// live slots for that version record the outage.
    pub async fn refresh(&self) -> Result<Option<Catalog>, DeviceError> {
        self.probe(false)
            .await?
            .map(|poll| poll.catalog)
            .transpose()
    }

    /// One correlated snapshot for the trusted Host publisher. Never look
    /// up samples one at a time after releasing the refresh lock.
    ///
    /// # Errors
    /// Refuses an unverifiable source fence. Inspect `catalog` for probe errors.
    pub async fn poll(&self) -> Result<Option<DevicePoll>, DeviceError> {
        self.probe(true).await
    }

    async fn probe(&self, publishing: bool) -> Result<Option<DevicePoll>, DeviceError> {
        let Some((_probe, saved)) = self.begin_probe().await? else {
            return Ok(None);
        };
        let result = Snapshot::read(&saved.credentials).await.map_err(provider);
        let mut fence = bounded(self.fence(&saved)).await?;
        let now = (self.clock)();
        let mut samples = Vec::new();
        let catalog = fence.live.refresh(
            version(&saved),
            self.generation(&saved),
            result,
            now,
            &mut samples,
        );
        let mut poll = DevicePoll::new(catalog, now, samples);
        fence.live.route(&mut poll, publishing);
        Ok(Some(poll))
    }

    async fn acquire(
        &self,
        endpoint: Endpoint,
        meter: bool,
    ) -> Result<Box<dyn SourceHold>, DeviceError> {
        let saved = self.saved().await?.ok_or(DeviceError::SourceChanged)?;
        let fence = self.fence(&saved).await?;
        self.held(endpoint, saved, fence, meter)
    }

    /// Acquire a manual source on the Host's existing permission transaction.
    /// The source hold takes ownership of that transaction through handoff.
    ///
    /// # Errors
    /// Refuses managed, missing, stale or unverifiable sources.
    pub async fn hold_manual_in(
        &self,
        mut tx: Transaction<'static>,
        endpoint: Endpoint,
    ) -> Result<Box<dyn SourceHold>, DeviceError> {
        if self.supervisor.is_some() {
            return Err(DeviceError::SourceChanged);
        }
        bounded(async {
            let saved = store::read_manual((&mut tx).into())
                .await
                .map_err(database)?
                .ok_or(DeviceError::SourceChanged)?;
            let fence = Fence {
                reservation: Reservation::new(&saved, tx),
                live: self.live.clone().lock_owned().await,
            };
            self.held(endpoint, saved, fence, false)
        })
        .await
    }

    fn held(
        &self,
        endpoint: Endpoint,
        saved: SavedConnection,
        fence: Fence,
        meter: bool,
    ) -> Result<Box<dyn SourceHold>, DeviceError> {
        if endpoint.source != saved.source_id.into()
            || endpoint.generation != self.generation(&saved)
        {
            return Err(DeviceError::SourceChanged);
        }
        let catalog = if meter {
            fence.live.meter_catalog(version(&saved), endpoint)?
        } else {
            fence.live.catalog(version(&saved), endpoint)?
        };
        Ok(Box::new(Held {
            fence,
            catalog,
            target: Target {
                endpoint,
                revision: saved.revision.into(),
            },
            connection: saved.credentials,
            clock: self.clock.clone(),
        }))
    }
}

fn version(saved: &SavedConnection) -> SourceVersion {
    SourceVersion {
        source: saved.source_id.into(),
        revision: saved.revision.into(),
    }
}

async fn bounded<T>(
    operation: impl Future<Output = Result<T, DeviceError>>,
) -> Result<T, DeviceError> {
    timeout(SOURCE_WAIT, operation)
        .await
        .or(Err(DeviceError::Unavailable))?
}

fn database(error: sqlx::Error) -> DeviceError {
    tracing::warn!(code = ?error.as_database_error().and_then(sqlx::error::DatabaseError::code), "cannot verify Home Assistant source");
    DeviceError::Unavailable
}

fn provider(error: Failure) -> DeviceError {
    match error {
        Failure::Provider(error) => {
            tracing::debug!(reason = error.reason(), "Home Assistant snapshot failed");
            DeviceError::Unavailable
        }
        Failure::Changed => DeviceError::SourceChanged,
        Failure::Ambiguous => DeviceError::Ambiguous,
    }
}

impl Provider for HomeAssistantDevices {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(self.refresh())
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(bounded(self.acquire(endpoint, false)))
    }

    fn hold_meter(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(bounded(self.acquire(endpoint, true)))
    }
}

struct Fence {
    reservation: Arc<Reservation>,
    live: OwnedMutexGuard<Live>,
}

struct Held {
    fence: Fence,
    catalog: Catalog,
    target: Target,
    connection: store::Connection,
    clock: Clock,
}

impl Held {
    async fn preflight(&mut self, deadline: Instant) -> Result<Snapshot, DeviceError> {
        timeout_at(deadline, Snapshot::read(&self.connection))
            .await
            .or(Err(DeviceError::Unavailable))
            .and_then(|result| result.map_err(provider))
            .inspect_err(|&error| {
                let now = self.now();
                let outages = self.fence.live.failed(error, now);
                self.fence.live.defer(outages);
            })
    }

    fn verify_switch(&mut self, snapshot: Snapshot) -> Result<client::VerifiedSwitch, DeviceError> {
        let channel = self.target.endpoint.channel;
        let now = self.now();
        let Some(report) = snapshot
            .reports()
            .find(|report| readings::channel(report) == channel)
        else {
            if snapshot.silent(channel.device.into(), channel.id.into()) {
                self.fence.live.switch_unavailable(channel, now);
                return Err(DeviceError::NotFresh);
            }
            self.fence.live.retire(channel);
            return Err(DeviceError::SourceChanged);
        };
        let sample = readings::sample(self.target, report, now)?;
        if sample.freshness(now) == Freshness::Unavailable {
            self.fence.live.switch_unavailable(channel, now);
            return Err(DeviceError::NotFresh);
        }
        let previous = self.latest().ok_or(DeviceError::NotFresh)?;
        if previous.freshness(now) != Freshness::Fresh
            || sample.freshness(now) != Freshness::Fresh
            || sample.observed_at() < previous.observed_at()
            || (sample.observed_at() == previous.observed_at() && sample != previous)
        {
            return Err(DeviceError::NotFresh);
        }
        snapshot
            .into_switch(channel.device.into(), channel.id.into())
            .ok_or(DeviceError::SourceChanged)
    }

    async fn handoff(
        mut self: Box<Self>,
        snapshot: Snapshot,
        state: client::SwitchState,
        deadline: Instant,
        _fences: impl Send,
    ) -> Result<(Pending, bool), DeviceError> {
        // Check freshness inside the task: scheduling may consume the budget.
        let switch = self.verify_switch(snapshot)?;
        if Instant::now() >= deadline {
            return Err(DeviceError::Unavailable);
        }
        let pending = Pending(Some(self));
        // Once dispatch is polled even a write error may mean delivery.
        let acknowledged = tokio::select! {
            biased;
            () = tokio::time::sleep_until(deadline) => false,
            result = async { switch.dispatch(state).await?.confirm().await } => result.is_ok(),
        };
        Ok((pending, acknowledged))
    }
}

impl SourceHold for Held {
    fn into_publication(self: Box<Self>) -> Box<dyn Send> {
        Box::new(self.fence.reservation)
    }

    fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    fn latest(&self) -> Option<Sample> {
        self.fence.live.latest(self.target)
    }

    fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    fn set_switch<'a>(
        mut self: Box<Self>,
        command: SwitchCommand<'a>,
    ) -> Operation<'a, SwitchOutcome> {
        Box::pin(async move {
            let (target, state, fences) = command.into_fenced_parts();
            if target != self.target {
                return Err(DeviceError::SourceChanged);
            }
            let deadline = Instant::now() + CONTROL_WAIT;
            let snapshot = self.preflight(deadline).await?;
            let state = match state {
                SwitchState::On => client::SwitchState::On,
                SwitchState::Off => client::SwitchState::Off,
            };
            // Only the bounded handoff survives request cancellation. It owns
            // the source, permission and assignment until receipt or timeout.
            let task = tokio::spawn(self.handoff(snapshot, state, deadline, fences));
            let Ok(result) = task.await else {
                return Ok(SwitchOutcome::Uncertain);
            };
            let (mut pending, true) = result? else {
                return Ok(SwitchOutcome::Uncertain);
            };
            pending.0 = None;
            Ok(SwitchOutcome::Acknowledged)
        })
    }
}

// Only a receipt delivered to the caller preserves the original sample.
struct Pending(Option<Box<Held>>);

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(mut held) = self.0.take() {
            let now = held.now();
            held.fence
                .live
                .switch_unavailable(held.target.endpoint.channel, now);
        }
    }
}
