//! Bind a single physical endpoint, not a display label, network address,
//! or a bare node number that could be reused on another fabric.

use std::collections::BTreeSet;

use prism3d_contracts::host::devices_v1::{Capability, Evidence, SwitchState};
use prism3d_contracts::observations::measurements_v1::{Finite, Quality, Reading, Unit};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{DeviceError, Fabric};

// Matter Core, Node Identifier Allocations. In particular, never accept
// temporary/imported nodes or group IDs (device_command could multicast).
const LAST_OPERATIONAL: u64 = 0xffff_ffef_ffff_ffff;
const TEMPERATURE: u64 = 0x0302;
const HUMIDITY: u64 = 0x0307;
const ELECTRICAL: u64 = 0x0510;
const PLUG: u64 = 0x010a;

/// Controller receipt retained by Host. It confers no binding or control.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pairing {
    pub(super) fabric: Fabric,
    pub(super) node_id: u64,
    date_commissioned: String,
}

impl Pairing {
    pub(super) fn check(&self, fabric: Fabric) -> Result<(), DeviceError> {
        if self.fabric != fabric
            || !(1..=LAST_OPERATIONAL).contains(&self.node_id)
            || self
                .date_commissioned
                .parse::<chrono::NaiveDateTime>()
                .is_err()
        {
            return Err(DeviceError::SourceChanged);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
pub(super) struct Node {
    pub(super) node_id: u64,
    date_commissioned: String,
    available: bool,
    is_bridge: bool,
}

impl Node {
    pub(super) fn parse(value: Value) -> Result<Self, DeviceError> {
        serde_json::from_value(value).or(Err(DeviceError::InvalidReading))
    }

    pub(super) fn receipt(self, fabric: Fabric) -> Result<Pairing, DeviceError> {
        let pairing = Pairing {
            fabric,
            node_id: self.node_id,
            date_commissioned: self.date_commissioned,
        };
        pairing.check(fabric)?;
        Ok(pairing)
    }

    pub(super) fn verify(&self, expected: &Pairing) -> Result<(), DeviceError> {
        if self.node_id != expected.node_id || self.date_commissioned != expected.date_commissioned
        {
            return Err(DeviceError::SourceChanged);
        }
        if self.is_bridge {
            return Err(DeviceError::Unsupported);
        }
        if !self.available {
            return Err(DeviceError::Unavailable);
        }
        Ok(())
    }
}

/// Explicit operator intent, independent of equipment capabilities.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Access {
    Monitor,
    DedicatedOutlet,
}

/// Private, persistent Host record. Never restore live observations.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Enrollment {
    pub(super) pairing: Pairing,
    pub(super) endpoint: u16,
    unique_id: String,
    types: BTreeSet<u64>,
    access: Access,
    // Matter cluster IDs with a verified attribute at enrollment.
    clusters: BTreeSet<u16>,
}

const ROLES: [(Capability, u16, u16); 5] = [
    (Capability::Temperature, 1026, 0),
    (Capability::RelativeHumidity, 1029, 0),
    (Capability::Power, 144, 8),
    (Capability::Energy, 145, 1),
    (Capability::Switch, 6, 0),
];

impl Enrollment {
    pub(super) fn review(
        pairing: Pairing,
        endpoint: u16,
        access: Access,
        attributes: &Value,
    ) -> Result<Self, DeviceError> {
        let unique_id = unique_id(attributes)?.to_owned();
        let types = device_types(attributes, endpoint)?;
        let mut record = Self {
            pairing,
            endpoint,
            unique_id,
            types,
            access,
            clusters: BTreeSet::new(),
        };
        for (role, cluster, attribute) in ROLES {
            if record.accepts(role)
                && attributes
                    .get(format!("{endpoint}/{cluster}/{attribute}"))
                    .is_some()
            {
                record.clusters.insert(cluster);
            }
        }
        record.check(record.pairing.fabric)?;
        record.verify(attributes)?;
        Ok(record)
    }

    fn accepts(&self, role: Capability) -> bool {
        match role {
            Capability::Temperature => self.types.contains(&TEMPERATURE),
            Capability::RelativeHumidity => self.types.contains(&HUMIDITY),
            Capability::Power | Capability::Energy => {
                self.types.contains(&ELECTRICAL) || self.types.contains(&PLUG)
            }
            Capability::Switch => {
                self.access == Access::DedicatedOutlet
                    && self.types.contains(&PLUG)
                    && self.types.iter().all(|id| matches!(*id, PLUG | ELECTRICAL))
            }
        }
    }

    pub(super) fn check(&self, fabric: Fabric) -> Result<(), DeviceError> {
        self.pairing.check(fabric)?;
        if self.endpoint == 0
            || self.endpoint == u16::MAX
            || self.clusters.is_empty()
            || self.roles().filter(|&role| self.accepts(role)).count() != self.clusters.len()
            || (self.access == Access::DedicatedOutlet && !self.clusters.contains(&6))
        {
            return Err(DeviceError::Unsupported);
        }
        Ok(())
    }

    /// Roles found at review, not a claim that they are currently available.
    pub fn roles(&self) -> impl Iterator<Item = Capability> + '_ {
        ROLES
            .into_iter()
            .filter_map(|(role, cluster, _)| self.clusters.contains(&cluster).then_some(role))
    }

    pub(super) fn verify(&self, attributes: &Value) -> Result<(), DeviceError> {
        if unique_id(attributes)? != self.unique_id
            || device_types(attributes, self.endpoint)? != self.types
        {
            return Err(DeviceError::SourceChanged);
        }
        if self.access == Access::DedicatedOutlet {
            verify_outlet(attributes, self.endpoint)?;
        }
        Ok(())
    }

    pub(super) fn evidence(&self, role: Capability, attributes: &Value) -> Evidence {
        let endpoint = self.endpoint;
        let value = |path: &str| &attributes[format!("{endpoint}/{path}")];
        match role {
            Capability::Temperature => {
                measurement(Unit::Celsius, value("1026/0"), -27315..=32767, 100.0)
            }
            Capability::RelativeHumidity => {
                measurement(Unit::Percent, value("1029/0"), 0..=10000, 100.0)
            }
            Capability::Power => measurement(Unit::Watts, value("144/8"), 0..=MAX_EXACT, 1000.0),
            // EnergyMeasurementStruct tag 0 is imported energy in mWh.
            Capability::Energy => measurement(
                Unit::KilowattHours,
                &value("145/1")["0"],
                0..=MAX_EXACT,
                1_000_000.0,
            ),
            Capability::Switch => Evidence::Switch(value("6/0").as_bool().map(|on| {
                if on {
                    SwitchState::On
                } else {
                    SwitchState::Off
                }
            })),
        }
    }
}

fn unique_id(attributes: &Value) -> Result<&str, DeviceError> {
    attributes["0/40/18"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 32 && !s.chars().any(char::is_control))
        .ok_or(DeviceError::SourceChanged)
}

fn device_types(attributes: &Value, endpoint: u16) -> Result<BTreeSet<u64>, DeviceError> {
    let list = attributes[format!("{endpoint}/29/0")]
        .as_array()
        .ok_or(DeviceError::SourceChanged)?;
    let mut types = BTreeSet::new();
    for entry in list {
        let id = entry["0"].as_u64().ok_or(DeviceError::InvalidReading)?;
        if !types.insert(id) {
            return Err(DeviceError::Ambiguous);
        }
    }
    Ok(types)
}

fn verify_outlet(attributes: &Value, endpoint: u16) -> Result<(), DeviceError> {
    // An ICD controller can defer a command until the next check-in, after
    // our authorization fences expire. Require a non-ICD root descriptor.
    let root = &attributes["0/29/1"];
    if !includes(root, 40) || includes(root, 70) {
        return Err(DeviceError::Unsupported);
    }
    let commands = &attributes[format!("{endpoint}/6/65529")];
    if !includes(commands, 0) || !includes(commands, 1) {
        return Err(DeviceError::SourceChanged);
    }
    verify_single_relay(attributes, endpoint)
}

fn verify_single_relay(attributes: &Value, endpoint: u16) -> Result<(), DeviceError> {
    let servers = format!("{endpoint}/29/1");
    let state = format!("{endpoint}/6/0");
    if !includes(&attributes[&servers], 6) {
        return Err(DeviceError::SourceChanged);
    }
    for (path, value) in attributes.as_object().ok_or(DeviceError::InvalidReading)? {
        if (path.ends_with("/29/1") && path != &servers && includes(value, 6))
            || (path.ends_with("/6/0") && path != &state)
        {
            return Err(DeviceError::Ambiguous);
        }
    }
    Ok(())
}

fn includes(value: &Value, id: u64) -> bool {
    value
        .as_array()
        .is_some_and(|ids| ids.iter().any(|v| v.as_u64() == Some(id)))
}

// Do not round an arbitrary 64-bit meter reading into the nearest integer.
const MAX_EXACT: i64 = (1 << 53) - 1;

fn measurement(
    unit: Unit,
    raw: &Value,
    range: std::ops::RangeInclusive<i64>,
    scale: f64,
) -> Evidence {
    let reading = match raw
        .as_i64()
        .filter(|n| range.contains(n))
        .and_then(|_| raw.as_f64())
        .and_then(|n| Finite::new(n / scale))
    {
        Some(value) => Reading::Available {
            value,
            target: None,
            quality: Quality::Measured,
        },
        None => Reading::Unavailable,
    };
    Evidence::Measurement { unit, reading }
}
