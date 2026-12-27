//! Composite Settings keys shared by sampling and retention edits.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Device;
use crate::observations::measurements_v1::{Capability, Series};

/// Exact device incarnation.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceKey {
    source: Uuid,
    generation: Uuid,
    device: Uuid,
}

impl From<Device> for DeviceKey {
    fn from(key: Device) -> Self {
        Self {
            source: key.source.into(),
            generation: key.generation.into(),
            device: key.device.into(),
        }
    }
}

impl From<DeviceKey> for Device {
    fn from(key: DeviceKey) -> Self {
        Self {
            source: key.source.into(),
            generation: key.generation.into(),
            device: key.device.into(),
        }
    }
}

/// Exact reading on that device.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SeriesKey {
    device: DeviceKey,
    #[serde(with = "Kind")]
    capability: Capability,
    channel: Uuid,
}

impl From<Series> for SeriesKey {
    fn from(series: Series) -> Self {
        Self {
            device: Device::from(series).into(),
            capability: series.capability,
            channel: series.channel.into(),
        }
    }
}

impl From<SeriesKey> for Series {
    fn from(key: SeriesKey) -> Self {
        let device = Device::from(key.device);
        Self {
            source: device.source,
            generation: device.generation,
            device: device.device,
            capability: key.capability,
            channel: key.channel.into(),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(remote = "Capability", rename_all = "snake_case")]
enum Kind {
    Temperature,
    RelativeHumidity,
    FanSpeed,
    Power,
    Energy,
}
