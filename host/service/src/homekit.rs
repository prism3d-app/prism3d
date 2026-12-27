//! Optional read-only HomeKit Accessory Protocol provider, independent
//! of Apple Home, Matter and Home Assistant. One adapter per pairing.

mod pairing;
mod quarantine;
mod sensors;
#[cfg(test)]
mod tests;
mod wire;

use std::{fmt, sync::Arc, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::host::{
    configuration_v1::SourceVersion,
    devices_v1::{
        Authority, Catalog, Channel, DeviceError, Endpoint, Freshness, Operation, PermissionHold,
        Provider, Sample, SourceHold, SwitchCommand, SwitchOutcome,
    },
    identity_v1::{Action, Caller},
    source_bindings_v1::{SourceBindingChecks, SourceChange},
};
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::timeout,
};
use uuid::Uuid;

use crate::SettingsKey;
use pairing::Pairing;
pub use pairing::{Connection, Error, Registration};
use quarantine::Quarantine;
use sensors::Readings;

// Wait for at most one complete preceding read or removal.
const WAIT: Duration = Duration::from_secs(10);
// Include TCP, mutual authentication and the encrypted operation.
const IO: Duration = Duration::from_secs(8);
// Three missed 30-second polls expire the last reading.
const FRESH: TimeDelta = TimeDelta::seconds(90);

/// Trusted enrollment code retains this permission fence through its
/// configuration commit. Domains receive only the scoped `Devices` port.
pub struct Administration {
    _guard: PermissionHold,
}

impl Administration {
    /// Recheck the original caller against the Host writer fence.
    ///
    /// # Errors
    /// Refuses a missing, expired or non-Admin grant.
    pub async fn hold(authority: &dyn Authority, caller: &Caller) -> Result<Self, DeviceError> {
        Ok(Self {
            _guard: authority.hold(caller, Action::Administer).await?,
        })
    }

    /// Attempt one explicit first pairing with an eight-digit setup code.
    /// Persist the returned sealed record before discovery so a failure
    /// reading services does not strand a successful pairing.
    ///
    /// # Errors
    /// Refuses a paired or busy accessory, invalid code or failed proof.
    /// `Uncertain` requires manual reconciliation, not a retry.
    pub async fn pair(
        &self,
        registration: Registration,
        connection: Connection,
        code: &str,
        key: &SettingsKey,
    ) -> Result<Vec<u8>, Error> {
        Pairing::setup(registration, connection, code, key).await
    }

    /// Exclude new bindings before asking installed owners about this
    /// source. Keep the returned fence through Host commit or rollback.
    ///
    /// # Errors
    /// Refuses a stale version, timeout, failed check or existing binding.
    pub async fn removal(
        self,
        adapter: &HomeKit,
        expected: SourceVersion,
        owners: SourceBindingChecks<'_>,
    ) -> Result<Removal, Error> {
        let guard = adapter.writer(expected).await?;
        timeout(WAIT, owners.check(expected.source, SourceChange::Remove))
            .await
            .or(Err(Error::Unavailable))??;
        Ok(Removal {
            _admin: self,
            guard,
        })
    }
}

/// Exclusive reservation of an unbound registration and its Admin grant.
#[must_use = "retain through Host commit or rollback"]
pub struct Removal {
    _admin: Administration,
    guard: OwnedMutexGuard<Option<State>>,
}

impl Removal {
    /// Disable local access without contacting the peer. Delete the
    /// sealed record in the same Host configuration operation.
    pub fn revoke(&mut self) {
        *self.guard = None;
    }

    /// Remove only our own, sole admin pairing over a verified connection.
    /// Local access ends before sending, including on cancellation.
    ///
    /// # Errors
    /// Refuses stale, shared or unverifiable pairings. A lost acknowledgement
    /// leaves local access disabled and remote removal uncertain.
    pub async fn unpair(&mut self) -> Result<(), Error> {
        let state = self.guard.as_ref().ok_or(Error::Changed)?;
        let wire = timeout(IO, state.pairing.exclusive(state.connection))
            .await
            .or(Err(Error::Unavailable))??;
        let removed = self.guard.take().ok_or(Error::Changed)?;
        timeout(IO, removed.pairing.remove(wire))
            .await
            .or(Err(Error::Uncertain))?
    }
}

/// One serialized poller and source fence; no tasks or sockets at startup.
pub struct HomeKit {
    state: Arc<Mutex<Option<State>>>,
    now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

struct State {
    registration: Registration,
    connection: Connection,
    pairing: Pairing,
    last: Option<DateTime<Utc>>,
    samples: Vec<Sample>,
}

impl fmt::Debug for HomeKit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HomeKit(..)")
    }
}

/// One report for the Host publisher. Handle the outage samples even
/// when authentication, transport or service validation failed.
#[derive(Debug)]
pub struct Poll {
    pub status: Result<(), DeviceError>,
    pub samples: Vec<Sample>,
}

impl HomeKit {
    /// Restore only from protected Host storage, never from a consumer.
    /// Does not restore live observations or initiate Pair Setup.
    ///
    /// # Errors
    /// Refuses a changed address, identity, revision, key or ciphertext.
    pub fn restore(
        registration: Registration,
        connection: Connection,
        key: &SettingsKey,
        sealed: &[u8],
    ) -> Result<Self, Error> {
        let pairing = Pairing::open(registration, connection, key, sealed)?;
        let state = State {
            registration,
            connection,
            pairing,
            last: None,
            samples: Vec::new(),
        };
        Ok(Self {
            state: Arc::new(Mutex::new(Some(state))),
            now: Arc::new(Utc::now),
        })
    }

    /// Save the pinned registry and keys before permitting bindings, and
    /// replace the snapshot on quarantine before resuming or restarting.
    ///
    /// # Errors
    /// Refuses removed or not yet discovered registrations.
    pub async fn snapshot(
        &self,
        expected: SourceVersion,
        key: &SettingsKey,
    ) -> Result<Vec<u8>, Error> {
        let guard = self.writer(expected).await?;
        let state = guard.as_ref().ok_or(Error::Changed)?;
        if state.pairing.registry.is_none() && state.pairing.quarantine.is_none() {
            return Err(Error::Changed);
        }
        state
            .pairing
            .seal(state.registration, state.connection, key)
    }

    async fn lock(&self) -> Result<OwnedMutexGuard<Option<State>>, DeviceError> {
        timeout(WAIT, self.state.clone().lock_owned())
            .await
            .or(Err(DeviceError::Unavailable))
    }

    async fn writer(
        &self,
        expected: SourceVersion,
    ) -> Result<OwnedMutexGuard<Option<State>>, Error> {
        let guard = self.lock().await.or(Err(Error::Unavailable))?;
        if guard.as_ref().map(|state| state.registration.version) != Some(expected) {
            return Err(Error::Changed);
        }
        Ok(guard)
    }

    /// Authenticate afresh and read one complete accessory database.
    ///
    /// # Errors
    /// Refuses removal, clock regression or a lock timeout. Inspect the
    /// returned status separately from the measurements.
    pub async fn poll(&self) -> Result<Poll, DeviceError> {
        let mut guard = self.lock().await?;
        let state = guard.as_mut().ok_or(DeviceError::SourceChanged)?;
        state.poll((self.now)()).await
    }
}

impl State {
    async fn read(&mut self) -> Result<Readings, DeviceError> {
        let mut wire = match self.pairing.connect(self.connection).await {
            Ok(wire) => wire,
            Err(Error::Stale) => return Err(DeviceError::SourceChanged),
            Err(_) => return Err(DeviceError::Unavailable),
        };
        let bytes = wire
            .request("/accessories", &[])
            .await
            .or(Err(DeviceError::Unavailable))?;
        sensors::parse(&bytes, &mut self.pairing.registry)
    }

    async fn poll(&mut self, at: DateTime<Utc>) -> Result<Poll, DeviceError> {
        if let Some(conflict) = self.pairing.quarantine {
            return conflict.report(self);
        }
        if self.last.is_some_and(|last| last >= at) {
            return Err(DeviceError::NotFresh);
        }
        let until = at
            .checked_add_signed(FRESH)
            .ok_or(DeviceError::InvalidReading)?;
        let result = timeout(IO, self.read())
            .await
            .unwrap_or(Err(DeviceError::Unavailable));
        if let Err(error @ (DeviceError::SourceChanged | DeviceError::Ambiguous)) = result {
            let conflict = Quarantine::new(error, at);
            self.pairing.quarantine = Some(conflict);
            self.samples.clear();
            return conflict.report(self);
        }
        let mut samples = Vec::new();
        if let Some(registry) = &self.pairing.registry {
            for &sensor in registry.keys() {
                let value = result.as_ref().ok().and_then(|r| r.get(&sensor)).copied();
                samples.push(Sample::new(
                    self.registration.target(sensor),
                    Uuid::new_v4().into(),
                    at,
                    until,
                    sensor.evidence(value),
                )?);
            }
        }
        self.last = Some(at);
        self.samples.clone_from(&samples);
        Ok(Poll {
            status: result.map(|_| ()),
            samples,
        })
    }

    fn catalog(&self, channels: impl Iterator<Item = Channel>) -> Result<Catalog, DeviceError> {
        let ids = self.registration;
        Catalog::new(ids.version, ids.generation, channels)
    }
}

impl Provider for HomeKit {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async move {
            let mut guard = self.lock().await?;
            let Some(state) = guard.as_mut() else {
                return Ok(None);
            };
            let poll = state.poll((self.now)()).await?;
            poll.status?;
            let now = (self.now)();
            let channels = poll
                .samples
                .iter()
                .filter(|s| s.freshness(now) == Freshness::Fresh)
                .map(|s| s.target().endpoint.channel);
            state.catalog(channels).map(Some)
        })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        self.reserve(endpoint, None)
    }
}

impl HomeKit {
    fn reserve(
        &self,
        endpoint: Endpoint,
        publishing: Option<Sample>,
    ) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let guard = self.lock().await?;
            let state = guard.as_ref().ok_or(DeviceError::SourceChanged)?;
            if let Some(conflict) = state.pairing.quarantine {
                conflict.check(state, publishing)?;
            }
            let registry = state
                .pairing
                .registry
                .as_ref()
                .ok_or(DeviceError::SourceChanged)?;
            let catalog = state.catalog(
                registry
                    .keys()
                    .map(|&s| state.registration.target(s).endpoint.channel),
            )?;
            if !catalog.targets().any(|t| t.endpoint == endpoint) {
                return Err(DeviceError::SourceChanged);
            }
            let latest = state
                .samples
                .iter()
                .find(|s| s.target().endpoint == endpoint)
                .copied();
            Ok(Box::new(Held {
                _guard: guard,
                catalog,
                latest,
                now: self.now.clone(),
            }) as Box<dyn SourceHold>)
        })
    }
}

struct Held {
    _guard: OwnedMutexGuard<Option<State>>,
    catalog: Catalog,
    latest: Option<Sample>,
    now: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.catalog
    }
    fn latest(&self) -> Option<Sample> {
        self.latest
    }
    fn now(&self) -> DateTime<Utc> {
        (self.now)()
    }
    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        Box::pin(async { Err(DeviceError::Unsupported) })
    }
}
