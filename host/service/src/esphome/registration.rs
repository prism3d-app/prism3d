//! The wire key is only a route within a particular node's current catalog.
//! Never derive a durable channel ID from it or a display label.

use std::collections::{BTreeMap, HashSet};

use esphome_client::types::{
    EntityCategory, EspHomeMessage, ListEntitiesSensorResponse, SensorStateClass,
};
use prism3d_contracts::{
    host::devices_v1::{Capability, Channel, Target},
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{DeviceError, Endpoint, SourceVersion};

// Limit per-node live state independently of the wire discovery budget.
const MAX_CHANNELS: usize = 32;
// ESPHome name and object ID limits, in UTF-8 bytes.
const MAX_LABEL: usize = 120;

#[derive(Default)]
pub(super) struct Inventory {
    keys: HashSet<u32>,
    names: HashSet<String>,
    objects: HashSet<String>,
    pub(super) sensors: Vec<Sensor>,
}

impl Inventory {
    pub(super) fn add(
        &mut self,
        node: &Sha256,
        entity: ListEntitiesSensorResponse,
    ) -> Result<(), DeviceError> {
        // Even incompatible sensors can collide on a wire route. Reject
        // ambiguous setup choices too, including when object_id is omitted.
        if entity.key == 0 || !self.keys.insert(entity.key) {
            return Err(DeviceError::Ambiguous);
        }
        let object = entity.object_id.clone();
        if let Some(sensor) = Sensor::from_entity(node, entity) {
            if !self.names.insert(sensor.name.clone())
                || (!object.is_empty() && !self.objects.insert(object))
            {
                return Err(DeviceError::Ambiguous);
            }
            self.sensors.push(sensor);
        }
        Ok(())
    }
}

/// One compatible sensor returned by an authenticated probe. Persist the
/// complete record in Host, not just the label or current entity key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sensor {
    key: u32,
    name: String,
    unit: String,
    class: String,
    fingerprint: [u8; 32],
}

impl Sensor {
    /// A private setup label, not a binding identifier.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Only explicit measurement classes with compatible units qualify.
    pub fn capability(&self) -> Option<Capability> {
        match (self.class.as_str(), self.unit.as_str()) {
            ("temperature", "°C" | "°F" | "K") => Some(Capability::Temperature),
            ("humidity", "%") => Some(Capability::RelativeHumidity),
            ("power", "W" | "mW" | "kW") => Some(Capability::Power),
            ("energy", "Wh" | "kWh" | "MWh") => Some(Capability::Energy),
            _ => None,
        }
    }

    fn from_entity(node: &Sha256, entity: ListEntitiesSensorResponse) -> Option<Self> {
        if !has_identity(&entity) {
            return None;
        }
        let expected = if entity.device_class == "energy" {
            SensorStateClass::StateClassTotalIncreasing
        } else {
            SensorStateClass::StateClassMeasurement
        };
        if entity.disabled_by_default
            || entity.entity_category != i32::from(EntityCategory::None)
            || entity.state_class != i32::from(expected)
        {
            return None;
        }
        // Hash the canonical protobuf, not field order on the wire. Include
        // even presentation changes rather than risk reusing a reassigned key.
        let encoded = Vec::<u8>::from(EspHomeMessage::from(entity.clone()));
        let sensor = Self {
            key: entity.key,
            name: entity.name,
            unit: entity.unit_of_measurement,
            class: entity.device_class,
            fingerprint: node.clone().chain_update(encoded).finalize().into(),
        };
        sensor.capability()?;
        Some(sensor)
    }
}

fn has_identity(entity: &ListEntitiesSensorResponse) -> bool {
    // Recent firmware omits object_id. Require an explicit name, and
    // validate the object ID when present. The fingerprint pins both.
    valid_label(&entity.name) && (entity.object_id.is_empty() || valid_label(&entity.object_id))
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.trim() == label
        && label.len() <= MAX_LABEL
        && !label.chars().any(char::is_control)
}

/// A reviewed mapping. The Host supplies opaque IDs and never reuses a
/// generation when a sensor or device is replaced.
#[derive(PartialEq, Eq)]
pub struct Registration {
    pub(super) version: SourceVersion,
    pub(super) generation: SourceGeneration,
    pub(super) routes: BTreeMap<u32, Route>,
}

#[derive(PartialEq, Eq)]
pub(super) struct Route {
    pub(super) channel: Channel,
    pub(super) sensor: Sensor,
}

impl Route {
    pub(super) fn unit(&self) -> &str {
        &self.sensor.unit
    }
}

impl Registration {
    /// Attach independently persisted channel IDs to selected probe results.
    ///
    /// # Errors
    /// Rejects missing, excessive, unsupported or ambiguous selections.
    pub fn new(
        version: SourceVersion,
        generation: SourceGeneration,
        device: DeviceId,
        selected: Vec<(ChannelId, Sensor)>,
    ) -> Result<Self, DeviceError> {
        let ids = [
            Uuid::from(version.source),
            version.revision.into(),
            generation.into(),
            device.into(),
        ];
        if ids.iter().any(Uuid::is_nil) || !(1..=MAX_CHANNELS).contains(&selected.len()) {
            return Err(DeviceError::Unsupported);
        }
        let mut routes = BTreeMap::new();
        let mut used = HashSet::new();
        for (id, sensor) in selected {
            if Uuid::from(id).is_nil() || sensor.key == 0 {
                return Err(DeviceError::Unsupported);
            }
            let channel = Channel {
                device,
                id,
                capability: sensor.capability().ok_or(DeviceError::Unsupported)?,
            };
            if !used.insert(id)
                || routes
                    .insert(sensor.key, Route { channel, sensor })
                    .is_some()
            {
                return Err(DeviceError::Ambiguous);
            }
        }
        Ok(Self {
            version,
            generation,
            routes,
        })
    }

    pub(super) fn verify(&self, current: &[Sensor]) -> Result<(), DeviceError> {
        if self
            .routes
            .values()
            .all(|route| current.contains(&route.sensor))
        {
            Ok(())
        } else {
            Err(DeviceError::SourceChanged)
        }
    }

    pub(super) fn target(&self, channel: Channel) -> Target {
        Target {
            endpoint: Endpoint {
                source: self.version.source,
                generation: self.generation,
                channel,
            },
            revision: self.version.revision,
        }
    }
}
