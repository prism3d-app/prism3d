//! The editable portion of a response is also the entire write request.
//! Lists preserve duplicate keys until validation, including composite keys.

use std::{
    collections::{BTreeMap, HashMap},
    hash::Hash,
    num::NonZeroU32,
};

use prism3d_contracts::observations::{
    capture_v1::{
        Configuration, Device, Phase, Profile, Purpose, Sampling, Schedule, Settings,
        archives::{self, Rule},
    },
    measurements_v1::{Capability, Series},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Failure;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edit {
    revision: Uuid,
    workshop: Vec<Cell>,
    profiles: Vec<Named>,
    assignments: Vec<Assignment>,
    devices: Vec<DeviceOverride>,
    series: Vec<SeriesOverride>,
    #[serde(
        default,
        deserialize_with = "archive_rules",
        skip_serializing_if = "Option::is_none"
    )]
    archives: Option<Vec<Rule>>,
}

// Omission is the old editor. Explicit null is not an instruction to clear.
fn archive_rules<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<Rule>>, D::Error> {
    Vec::deserialize(d).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Named {
    id: Uuid,
    name: String,
    schedule: Vec<Cell>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Assignment {
    device: DeviceKey,
    profile: Uuid,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DeviceOverride {
    device: DeviceKey,
    schedule: Vec<Cell>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SeriesOverride {
    series: SeriesKey,
    schedule: Vec<Cell>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DeviceKey {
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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SeriesKey {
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

#[derive(Deserialize, Serialize)]
#[serde(remote = "Phase", rename_all = "snake_case")]
pub(super) enum State {
    Idle,
    Preparation,
    Print,
    Pause,
    Fault,
    Cooldown,
}

#[derive(Deserialize, Serialize)]
#[serde(remote = "Purpose", rename_all = "snake_case")]
pub(super) enum Use {
    History,
    PreEvent,
    Detector,
    Archive,
}

#[derive(Deserialize, Serialize)]
#[serde(remote = "Sampling", rename_all = "snake_case")]
pub(super) enum Mode {
    Off,
    IntervalSeconds(NonZeroU32),
    OnChange,
    Full,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cell {
    #[serde(with = "State")]
    phase: Phase,
    #[serde(with = "Use")]
    purpose: Purpose,
    #[serde(with = "Mode")]
    sampling: Sampling,
}

pub(super) fn cells(schedule: Schedule) -> Vec<Cell> {
    schedule
        .into_iter()
        .map(|((phase, purpose), sampling)| Cell {
            phase,
            purpose,
            sampling,
        })
        .collect()
}

fn schedule(cells: Vec<Cell>) -> Result<Schedule, Failure> {
    let mut values = BTreeMap::new();
    for cell in cells {
        if values
            .insert((cell.phase, cell.purpose), cell.sampling)
            .is_some()
        {
            return Err(Failure::Invalid);
        }
    }
    Ok(values)
}

fn insert<K: Eq + Hash, V>(map: &mut HashMap<K, V>, key: K, value: V) -> Result<(), Failure> {
    if map.insert(key, value).is_some() {
        return Err(Failure::Invalid);
    }
    Ok(())
}

impl TryFrom<Edit> for archives::Edit {
    type Error = Failure;

    fn try_from(edit: Edit) -> Result<Self, Self::Error> {
        let mut config = Configuration {
            workshop: schedule(edit.workshop)?,
            ..Configuration::default()
        };
        for row in edit.profiles {
            let profile = Profile {
                name: row.name,
                schedule: schedule(row.schedule)?,
            };
            insert(&mut config.profiles, row.id.into(), profile)?;
        }
        for row in edit.assignments {
            insert(
                &mut config.assignments,
                row.device.into(),
                row.profile.into(),
            )?;
        }
        for row in edit.devices {
            insert(
                &mut config.devices,
                row.device.into(),
                schedule(row.schedule)?,
            )?;
        }
        for row in edit.series {
            insert(
                &mut config.series,
                row.series.into(),
                schedule(row.schedule)?,
            )?;
        }
        Ok(Self {
            settings: Settings {
                revision: edit.revision.into(),
                configuration: config,
            },
            archives: edit.archives,
        })
    }
}

impl Edit {
    pub(super) fn new(settings: Settings, archives: Vec<Rule>) -> Self {
        let config = settings.configuration;
        Self {
            revision: settings.revision.into(),
            archives: (!archives.is_empty()).then_some(archives),
            workshop: cells(config.workshop),
            profiles: config
                .profiles
                .into_iter()
                .map(|(id, profile)| Named {
                    id: id.into(),
                    name: profile.name,
                    schedule: cells(profile.schedule),
                })
                .collect(),
            assignments: config
                .assignments
                .into_iter()
                .map(|(device, profile)| Assignment {
                    device: device.into(),
                    profile: profile.into(),
                })
                .collect(),
            devices: config
                .devices
                .into_iter()
                .map(|(device, schedule)| DeviceOverride {
                    device: device.into(),
                    schedule: cells(schedule),
                })
                .collect(),
            series: config
                .series
                .into_iter()
                .map(|(series, schedule)| SeriesOverride {
                    series: series.into(),
                    schedule: cells(schedule),
                })
                .collect(),
        }
    }
}
