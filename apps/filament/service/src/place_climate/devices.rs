//! Human monitoring and reviewed edits for one release-registered connection.
//! Publisher grants and device discovery are not evidence of viewer access.

use std::sync::Arc;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, BindingEdit, BindingOwner, Capability, DeviceError, DeviceGrant, Devices,
            Evidence, Freshness, Target, Transition,
        },
        identity_v1::Caller,
    },
    observations::measurements_v1::{PlaceId, Reading, Unit},
};

use super::PlaceChannels;
use crate::{Mode, database::Pool};

/// One visible role. No device identifier, discovery target or switch state
/// leaves the owner on this path. An explicit outage is `Reading::Unavailable`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PlaceReading {
    Unbound,
    /// No observation in this assignment interval under the current credential.
    Waiting,
    Observed {
        at: DateTime<Utc>,
        unit: Unit,
        reading: Reading,
        freshness: Freshness,
    },
}

/// A Filament-only device registration. Never give a request the underlying
/// grant, binding callback or provider.
pub struct PlaceDevices {
    channels: Arc<PlaceChannels>,
    devices: Devices,
    grant: DeviceGrant,
}

impl PlaceDevices {
    /// Register the Filament audience with the installation's local Host.
    /// Use `bind_device_host` for local Home Assistant and `bind_devices` for
    /// an independent provider.
    ///
    /// # Errors
    /// Supervisor admission cannot exclude an external role change through
    /// disclosure or commit. Do not substitute local sign-in or a cached role.
    pub fn local(
        pool: Pool,
        mode: Mode,
        register: impl FnOnce(Arc<dyn BindingOwner>) -> (DeviceGrant, Devices),
    ) -> Result<Self, DeviceError> {
        if mode == Mode::HomeAssistant {
            return Err(DeviceError::Unavailable);
        }
        let channels = Arc::new(PlaceChannels::new(pool, mode));
        let (grant, devices) = register(channels.clone());
        Ok(Self {
            channels,
            devices,
            grant,
        })
    }

    /// Offer only measurable targets to an Admin. `None` means unconfigured.
    ///
    /// # Errors
    /// Refuses failed discovery or lost access, including during the probe.
    pub async fn discover(&self, caller: &Caller) -> Result<Option<Vec<Target>>, DeviceError> {
        let catalog = self.devices.discover(&self.grant, caller).await?;
        Ok(catalog.map(|catalog| {
            catalog
                .targets()
                .filter(|target| target.endpoint.channel.capability != Capability::Switch)
                .collect()
        }))
    }

    /// Return the exact assignment for Admin review, even when dormant.
    ///
    /// # Errors
    /// Refuses a lost grant, hidden place, invalid role or unavailable owner.
    pub async fn assignment(
        &self,
        caller: &Caller,
        place: PlaceId,
        role: Capability,
    ) -> Result<Option<Assignment>, DeviceError> {
        let _permission = self.devices.hold_admin(&self.grant, caller).await?;
        self.channels.lookup(place, role).await
    }

    /// Read only the current role of a visible place, including for an
    /// admitted open-workshop Guest.
    ///
    /// # Errors
    /// A changed assignment or source, lost permission or unavailable
    /// dependency is never an empty role or a zero measurement.
    pub async fn current(
        &self,
        caller: &Caller,
        place: PlaceId,
        role: Capability,
    ) -> Result<PlaceReading, DeviceError> {
        let key = {
            // Release both reservations before Devices rechecks permission,
            // source and this exact key. SQLite has only one Host writer.
            let _permission = self.devices.hold_view(&self.grant, caller).await?;
            let Some(row) = self.channels.lookup(place, role).await? else {
                return Ok(PlaceReading::Unbound);
            };
            row.key()
        };
        let Some(live) = self.devices.current(&self.grant, caller, key).await? else {
            return Ok(PlaceReading::Waiting);
        };
        let Evidence::Measurement { unit, reading } = live.sample.evidence() else {
            return Err(DeviceError::InvalidReading);
        };
        Ok(PlaceReading::Observed {
            at: live.sample.observed_at(),
            unit,
            reading,
            freshness: live.freshness,
        })
    }

    /// Apply the original revision and exact discovery target, or detach
    /// explicitly without contacting the old provider.
    ///
    /// # Errors
    /// Refuses lost Admin authority, changed targets and stale local edits.
    /// After an interrupted commit, read the assignment again before editing.
    pub async fn edit(
        &self,
        caller: &Caller,
        edit: BindingEdit,
    ) -> Result<Transition, DeviceError> {
        self.channels
            .edit(&self.devices, &self.grant, caller, edit)
            .await
    }
}
