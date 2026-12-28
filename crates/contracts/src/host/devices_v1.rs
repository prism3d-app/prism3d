//! Host device capabilities. Release wiring gives each domain a scoped
//! [`Devices`] port, never the adapter, connection details or a wire command.

use std::{collections::HashSet, future::Future, pin::Pin};

use super::{
    configuration_v1::{SourceId, SourceRevision, SourceVersion},
    identity_v1::IdentityError,
};
use crate::observations::measurements_v1::{
    self as measurements, ChannelId, DeviceId, Series, SourceGeneration, WriteError,
};

mod bindings;
mod meter;
mod port;
mod readings;
pub mod recovery;
mod session;

pub use bindings::{Assignment, BindingEdit, BindingKey, EditHold, Transition};
pub use meter::{MeterHold, MeterSource};
pub use port::{
    Authority, BindingHold, BindingOwner, DeviceGrant, Devices, Outlet, PermissionHold, Provider,
    SourceHold, SwitchCommand, SwitchOutcome, bind_device_host, bind_devices,
};
pub use readings::{BoundReading, Current, Evidence, Freshness, Sample, SwitchState, publish};
pub use session::{DeviceHost, DeviceSession, SourceSession};

/// Version of the in-process device interface.
pub const VERSION: u16 = 1;

/// A provider advertises each capability independently, including control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Capability {
    Temperature,
    RelativeHumidity,
    Power,
    Energy,
    Switch,
}

impl Capability {
    fn measurement(self) -> Option<measurements::Capability> {
        use measurements::Capability as Kind;
        match self {
            Self::Temperature => Some(Kind::Temperature),
            Self::RelativeHumidity => Some(Kind::RelativeHumidity),
            Self::Power => Some(Kind::Power),
            Self::Energy => Some(Kind::Energy),
            Self::Switch => None,
        }
    }
}

/// Stable identity inside one generation, not a provider entity or label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Channel {
    pub device: DeviceId,
    pub capability: Capability,
    pub id: ChannelId,
}

/// Durable binding destination. Rotating credentials does not change it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Endpoint {
    pub source: SourceId,
    pub generation: SourceGeneration,
    pub channel: Channel,
}

impl Endpoint {
    /// The single normalized series for all bindings. A switch has none.
    #[must_use]
    pub fn series(self) -> Option<Series> {
        Some(Series {
            source: uuid::Uuid::from(self.source).into(),
            generation: self.generation,
            device: self.channel.device,
            capability: self.channel.capability.measurement()?,
            channel: self.channel.id,
        })
    }
}

/// Exact configuration used for discovery, an update or a control request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub endpoint: Endpoint,
    pub revision: SourceRevision,
}

/// One verified source snapshot. Never combine results from two connections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Catalog {
    version: SourceVersion,
    generation: SourceGeneration,
    channels: HashSet<Channel>,
}

impl Catalog {
    /// Construct from bounded, normalized discovery. The adapter first
    /// coalesces proven retransmissions, never ambiguous physical targets.
    ///
    /// # Errors
    /// Duplicate candidates for one identity make this discovery ambiguous.
    pub fn new(
        version: SourceVersion,
        generation: SourceGeneration,
        channels: impl IntoIterator<Item = Channel>,
    ) -> Result<Self, DeviceError> {
        let mut unique = HashSet::new();
        for channel in channels {
            if !unique.insert(channel) {
                return Err(DeviceError::Ambiguous);
            }
        }
        Ok(Self {
            version,
            generation,
            channels: unique,
        })
    }

    /// Admin choices. Presentation order and names are not identity.
    pub fn targets(&self) -> impl Iterator<Item = Target> + '_ {
        self.channels.iter().map(|&channel| Target {
            endpoint: Endpoint {
                source: self.version.source,
                generation: self.generation,
                channel,
            },
            revision: self.version.revision,
        })
    }

    fn resolve(&self, endpoint: Endpoint) -> Result<Target, DeviceError> {
        if endpoint.source != self.version.source
            || endpoint.generation != self.generation
            || !self.channels.contains(&endpoint.channel)
        {
            return Err(DeviceError::SourceChanged);
        }
        Ok(Target {
            endpoint,
            revision: self.version.revision,
        })
    }

    fn verify(&self, target: Target) -> Result<(), DeviceError> {
        if self.resolve(target.endpoint)? != target {
            return Err(DeviceError::SourceChanged);
        }
        Ok(())
    }
}

/// Refusals, not possible command deliveries. A lost reply is [`SwitchOutcome::Uncertain`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DeviceError {
    #[error("the caller cannot use this device operation")]
    Forbidden,
    #[error(transparent)]
    Identity(#[from] IdentityError),
    #[error("the source, permission or binding cannot be verified")]
    Unavailable,
    #[error("the source, revision or advertised capability changed")]
    SourceChanged,
    #[error("the saved binding or its effective interval changed")]
    BindingChanged,
    #[error("device identity or exclusive assignment is ambiguous")]
    Ambiguous,
    #[error("the capability does not support this operation")]
    Unsupported,
    #[error("the evidence does not match the channel or unit")]
    InvalidReading,
    #[error("the device has no fresh state for this binding")]
    NotFresh,
    #[error(transparent)]
    Submission(#[from] WriteError),
}

/// Bounded operation on a release-wired device adapter.
pub type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, DeviceError>> + Send + 'a>>;
