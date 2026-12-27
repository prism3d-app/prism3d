//! A direct accessory (AID 1) may have one sensor service per role.
//! Never route a reading by array position, display name or IID alone.

use std::collections::{BTreeMap, HashSet};

use prism3d_contracts::{
    host::devices_v1::{Capability, DeviceError, Evidence},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(super) enum Sensor {
    Temperature,
    Humidity,
}

impl Sensor {
    pub(super) fn capability(self) -> Capability {
        match self {
            Self::Temperature => Capability::Temperature,
            Self::Humidity => Capability::RelativeHumidity,
        }
    }

    fn characteristic(self) -> &'static str {
        match self {
            Self::Temperature => "11",
            Self::Humidity => "10",
        }
    }

    fn unit(self) -> (&'static str, Unit) {
        match self {
            Self::Temperature => ("celsius", Unit::Celsius),
            Self::Humidity => ("percentage", Unit::Percent),
        }
    }

    pub(super) fn evidence(self, value: Option<Finite>) -> Evidence {
        let reading = match value {
            Some(value) => Reading::Available {
                value,
                target: None,
                quality: Quality::Measured,
            },
            None => Reading::Unavailable,
        };
        Evidence::Measurement {
            unit: self.unit().1,
            reading,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Instance {
    service: u64,
    characteristic: u64,
}

pub(super) type Registry = BTreeMap<Sensor, Instance>;
pub(super) type Readings = BTreeMap<Sensor, Finite>;

#[derive(Deserialize)]
struct Database {
    accessories: Vec<Accessory>,
}

#[derive(Deserialize)]
struct Accessory {
    aid: u64,
    services: Vec<Service>,
}

#[derive(Deserialize)]
struct Service {
    iid: u64,
    #[serde(rename = "type")]
    kind: String,
    characteristics: Vec<Characteristic>,
}

#[derive(Deserialize)]
struct Characteristic {
    iid: u64,
    #[serde(rename = "type")]
    kind: String,
    perms: Vec<String>,
    format: String,
    unit: Option<String>,
    #[serde(default)]
    value: Value,
    #[serde(default)]
    status: i32,
}

impl Characteristic {
    fn readable(&self) -> bool {
        self.perms.iter().any(|p| p == "pr")
    }

    fn healthy(&self) -> bool {
        match hap_type(&self.kind).as_str() {
            "75" => self.status == 0 && (self.value == true || self.value == 1), // Status Active
            "77" => self.status == 0 && self.value == 0,                         // Status Fault
            _ => true,
        }
    }

    fn reading(&self, sensor: Sensor) -> Option<Finite> {
        if self.status != 0
            || self.format != "float"
            || self
                .unit
                .as_ref()
                .is_some_and(|unit| unit != sensor.unit().0)
        {
            return None;
        }
        let value = self.value.as_f64()?;
        let min = match sensor {
            Sensor::Temperature => -273.15,
            Sensor::Humidity => 0.0,
        };
        (min..=100.0)
            .contains(&value)
            .then(|| Finite::new(value))
            .flatten()
    }
}

fn hap_type(kind: &str) -> String {
    let upper = kind.to_ascii_uppercase();
    upper
        .strip_suffix("-0000-1000-8000-0026BB765291")
        .unwrap_or(&upper)
        .trim_start_matches('0')
        .to_owned()
}

impl Service {
    fn sensor(&self) -> Option<Sensor> {
        match hap_type(&self.kind).as_str() {
            "8A" => Some(Sensor::Temperature),
            "82" => Some(Sensor::Humidity),
            _ => None,
        }
    }

    fn inspect(&self, registry: &mut Registry, readings: &mut Readings) -> Result<(), DeviceError> {
        let Some(sensor) = self.sensor() else {
            return Ok(());
        };
        let healthy = self.characteristics.iter().all(Characteristic::healthy);
        for item in &self.characteristics {
            if !item.readable() || hap_type(&item.kind) != sensor.characteristic() {
                continue;
            }
            let instance = Instance {
                service: self.iid,
                characteristic: item.iid,
            };
            if registry.insert(sensor, instance).is_some() {
                return Err(DeviceError::Ambiguous);
            }
            if healthy && let Some(value) = item.reading(sensor) {
                readings.insert(sensor, value);
            }
        }
        Ok(())
    }
}

pub(super) fn parse(bytes: &[u8], pinned: &mut Option<Registry>) -> Result<Readings, DeviceError> {
    let database: Database = serde_json::from_slice(bytes).or(Err(DeviceError::InvalidReading))?;
    let [accessory] = database.accessories.as_slice() else {
        return Err(DeviceError::Unsupported);
    };
    if accessory.aid != 1 {
        return Err(DeviceError::SourceChanged);
    }
    let mut ids = HashSet::new();
    let mut registry = Registry::new();
    let mut readings = Readings::new();
    for service in &accessory.services {
        let mut instances =
            std::iter::once(service.iid).chain(service.characteristics.iter().map(|item| item.iid));
        if instances.any(|iid| iid == 0 || !ids.insert(iid)) {
            return Err(DeviceError::Ambiguous);
        }
        service.inspect(&mut registry, &mut readings)?;
    }
    if let Some(previous) = pinned {
        verify_instances(previous, &registry, &ids)?;
    } else if !registry.is_empty() {
        *pinned = Some(registry);
    }
    Ok(readings)
}

fn verify_instances(
    pinned: &Registry,
    observed: &Registry,
    ids: &HashSet<u64>,
) -> Result<(), DeviceError> {
    // A missing role is a gap. Reuse of its IID for a different
    // characteristic or movement to another service is not a gap.
    for (role, instance) in pinned {
        if observed.get(role) != Some(instance)
            && (observed.contains_key(role) || ids.contains(&instance.characteristic))
        {
            return Err(DeviceError::SourceChanged);
        }
    }
    Ok(())
}
