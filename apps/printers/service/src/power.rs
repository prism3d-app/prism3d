//! Optional, capability-based printer power. No polling, provider credentials,
//! automatic commands or dependency from the printer and camera sessions.

pub mod alerts;
pub(crate) mod http;
pub(crate) mod store;
pub use http::discovery_version;

use std::{num::NonZeroU32, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, BindingEdit, BindingHold, BindingKey, BindingOwner, BoundReading,
            Capability, Catalog, DeviceError, DeviceGrant, Devices, Operation, Outlet,
            SwitchOutcome, SwitchState, Target, Transition,
        },
        identity_v1::{Admission, Caller},
    },
    machines::MachineId,
    observations::measurements_v1::{
        HistoryIssuer, HistoryReader, HistorySlice, ReadError, ReadPurpose, TimeRange,
    },
};
use tokio::time::timeout;

use crate::database::Pool;

// Match the existing outlet verification budget. Provider handoff has its
// own deadline: a timeout around a possible send must never look like refusal.
const OWNER_WAIT: Duration = Duration::from_secs(8);

/// One release registration, shared by all requests for this connection.
pub struct PowerDevices {
    pool: Pool,
    grant: DeviceGrant,
    devices: Devices,
    history: Option<(HistoryIssuer, Arc<dyn HistoryReader>)>,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
}

impl PowerDevices {
    /// Does this installation have reviewed assignments to refresh?
    /// Legacy entity names never start a capability monitor.
    ///
    /// # Errors
    /// A database failure is not evidence that monitoring is disabled.
    pub async fn assigned(pool: &Pool) -> Result<bool, DeviceError> {
        bounded(store::assigned(pool)).await
    }

    /// Have the release bind the Host authority and Machines callback to
    /// its provider. Neither the raw adapter nor a source hold enters Machines.
    #[must_use]
    pub fn new(
        pool: Pool,
        register: impl FnOnce(Arc<dyn BindingOwner>) -> (DeviceGrant, Devices),
    ) -> Self {
        let (grant, devices) = register(Arc::new(Bindings(pool.clone())));
        Self {
            pool,
            grant,
            devices,
            history: None,
            clock: Arc::new(Utc::now),
        }
    }

    /// Use the loopback provider's observation clock for assignment boundaries.
    #[cfg(feature = "power-fixture")]
    #[must_use]
    pub fn with_fixture_clock(
        mut self,
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    ) -> Self {
        self.clock = clock;
        self
    }

    /// Attach only the registered Machines graph reader and issuer.
    #[must_use]
    pub fn with_history(mut self, issuer: HistoryIssuer, reader: Arc<dyn HistoryReader>) -> Self {
        self.history = Some((issuer, reader));
        self
    }

    /// Discover choices for an Admin. Unconfigured is distinct from failure.
    ///
    /// # Errors
    /// Refuses failed authorization, discovery or revalidation.
    pub async fn discover(&self, caller: &Caller) -> Result<Option<Catalog>, DeviceError> {
        self.devices.discover(&self.grant, caller).await
    }

    /// Replace or detach one reviewed role, including a dormant assignment.
    ///
    /// # Errors
    /// Refuses lost authority, stale selections, conflicting outlets and
    /// stale revisions. Read back the binding after an interrupted commit.
    pub async fn edit(
        &self,
        caller: &Caller,
        edit: BindingEdit,
    ) -> Result<Transition, DeviceError> {
        let hold = self.devices.hold_edit(&self.grant, caller, edit).await?;
        let staged = bounded(store::stage(&self.pool, hold, None, &*self.clock)).await?;
        staged
            .commit()
            .await?
            .pop()
            .ok_or(DeviceError::BindingChanged)
    }

    /// Find a saved role after restart, including one needing Admin detach.
    /// A key alone never authorizes a read or command.
    ///
    /// # Errors
    /// Refuses a missing machine, non-power role or lost workshop access.
    pub async fn key(
        &self,
        caller: &Caller,
        machine: MachineId,
        capability: Capability,
    ) -> Result<Option<BindingKey>, DeviceError> {
        let _permission = self.devices.hold_view(&self.grant, caller).await?;
        bounded(store::key(&self.pool, machine, capability)).await
    }

    /// Read one authorized live slot, independent of graph capture.
    ///
    /// # Errors
    /// Refuses a stale binding, changed source or lost access.
    pub async fn current(
        &self,
        caller: &Caller,
        key: BindingKey,
    ) -> Result<Option<BoundReading>, DeviceError> {
        self.devices.current(&self.grant, caller, key).await
    }

    /// Hand off one explicit absolute state against the reviewed live target.
    /// An uncertain result requires fresh observation, never a retry.
    ///
    /// # Errors
    /// Returns only pre-send refusals, including failed ownership checks.
    pub async fn set_switch(
        &self,
        caller: &Caller,
        key: BindingKey,
        target: Target,
        state: SwitchState,
    ) -> Result<SwitchOutcome, DeviceError> {
        self.devices
            .set_switch(&self.grant, caller, key, target, state)
            .await
    }

    /// Read only the current meter interval. No writer reservation spans
    /// Observations I/O; recheck both fences before disclosing even an error.
    ///
    /// # Errors
    /// Refuses lost access, superseded keys, switches and out-of-scope ranges.
    pub async fn history(
        &self,
        caller: &Caller,
        key: BindingKey,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Result<HistorySlice, HistoryError> {
        let before = self.authorized(caller, key).await?.0;
        let scope = before.scope().ok_or(DeviceError::Unsupported)?;
        if !scope.covers(range) {
            return Err(ReadError::Forbidden.into());
        }
        let (issuer, reader) = self.history.as_ref().ok_or(ReadError::Absent)?;
        let grant = issuer.issue(scope, ReadPurpose::History)?;
        let result = timeout(OWNER_WAIT, reader.range(&grant, range, budget)).await;
        let (after, _guards) = self.authorized(caller, key).await?;
        if before != after {
            return Err(DeviceError::BindingChanged.into());
        }
        Ok(result.or(Err(ReadError::Unavailable))??)
    }

    async fn authorized(
        &self,
        caller: &Caller,
        key: BindingKey,
    ) -> Result<(Assignment, impl Send + use<>), DeviceError> {
        let permission = self.devices.hold_view(&self.grant, caller).await?;
        let (row, tx) = bounded(store::hold(&self.pool, key)).await?;
        Ok((row, (permission, tx)))
    }
}

/// Distinguish lost access or binding from an unavailable graph.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum HistoryError {
    #[error(transparent)]
    Device(#[from] DeviceError),
    #[error(transparent)]
    Read(#[from] ReadError),
}

struct Bindings(Pool);

impl BindingOwner for Bindings {
    fn hold(&self, _admission: Admission, key: BindingKey) -> Operation<'_, BindingHold> {
        // All shared fleet rows are visible to admitted viewers, including
        // Guests. Personal cloud printers are not in the printers table.
        Box::pin(async move {
            let (row, tx) = bounded(store::hold(&self.0, key)).await?;
            let outlet = if key.capability == Capability::Switch {
                Outlet::Exclusive
            } else {
                Outlet::ReadOnly
            };
            Ok(BindingHold::new(row, outlet, tx))
        })
    }
}

async fn bounded<T>(
    operation: impl Future<Output = Result<T, DeviceError>>,
) -> Result<T, DeviceError> {
    timeout(OWNER_WAIT, operation)
        .await
        .or(Err(DeviceError::Unavailable))?
}
