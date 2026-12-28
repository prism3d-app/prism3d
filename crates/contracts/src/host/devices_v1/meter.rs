//! Read-only source fences for owner-local power policy. This port cannot
//! discover hardware, poll, change a binding, or issue a command.

use std::sync::Arc;

use chrono::{DateTime, Utc};

use super::{
    Capability, DeviceError, DeviceGrant, Devices, Endpoint, Provider, Sample, SourceHold, Target,
};
use crate::host::identity_v1::Caller;

#[derive(Clone)]
pub struct MeterSource(Arc<dyn Provider>);

impl MeterSource {
    #[must_use]
    pub fn new(provider: Arc<dyn Provider>) -> Self {
        Self(provider)
    }

    /// Verify an already known meter. The returned guard is for a short
    /// local commit, never a notification-provider call.
    pub async fn hold(&self, endpoint: Endpoint) -> Result<MeterHold, DeviceError> {
        check(endpoint)?;
        MeterHold::from_source(self.0.hold_meter(endpoint).await?, endpoint, ())
    }
}

#[must_use = "keep the source and authorization stable through the local commit"]
pub struct MeterHold {
    pub target: Target,
    pub now: DateTime<Utc>,
    pub sample: Option<Sample>,
    _guard: Box<dyn Send>,
}

fn check(endpoint: Endpoint) -> Result<(), DeviceError> {
    if endpoint.channel.capability == Capability::Power {
        Ok(())
    } else {
        Err(DeviceError::Unsupported)
    }
}

impl MeterHold {
    fn from_source(
        source: Box<dyn SourceHold>,
        endpoint: Endpoint,
        permission: impl Send + 'static,
    ) -> Result<Self, DeviceError> {
        Ok(Self {
            target: source.catalog().resolve(endpoint)?,
            now: source.now(),
            sample: source.latest(),
            _guard: Box::new((source.into_publication(), permission)),
        })
    }
}

impl Devices {
    /// Fence the administering caller and exact source together. The owner
    /// must compare and lock its assignment in the ensuing local transaction.
    pub async fn hold_admin_meter(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
        endpoint: Endpoint,
    ) -> Result<MeterHold, DeviceError> {
        self.authorize(grant)?;
        check(endpoint)?;
        let mut permission = self.admin(caller).await?;
        let source = permission.guard.acquire(endpoint).await?;
        MeterHold::from_source(source, endpoint, permission)
    }
}
