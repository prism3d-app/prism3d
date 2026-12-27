//! Private capture policy format. Maps are lists of entries so composite
//! keys need no string grammar and duplicate keys survive until validation.

use std::num::NonZeroU32;

use super::SavedRule;
use prism3d_contracts::observations::{
    capture_v1::{
        Configuration, Device, Phase, Profile, Purpose, Sampling, Schedule, retention::Rules,
    },
    measurements_v1::{Capability, Series},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(tag = "version", deny_unknown_fields)]
enum Document {
    V1 {
        workshop: Vec<Cell>,
        profiles: Vec<(Uuid, String, Vec<Cell>)>,
        assignments: Vec<(DeviceKey, Uuid)>,
        devices: Vec<(DeviceKey, Vec<Cell>)>,
        series: Vec<SeriesOverride>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        archives: Vec<SavedRule>,
        #[serde(default, skip_serializing_if = "Rules::is_empty")]
        retention: Rules,
    },
}

#[derive(Serialize, Deserialize)]
struct DeviceKey(Uuid, Uuid, Uuid);

impl From<Device> for DeviceKey {
    fn from(device: Device) -> Self {
        Self(
            device.source.into(),
            device.generation.into(),
            device.device.into(),
        )
    }
}

impl From<DeviceKey> for Device {
    fn from(DeviceKey(source, generation, device): DeviceKey) -> Self {
        Self {
            source: source.into(),
            generation: generation.into(),
            device: device.into(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct SeriesOverride(
    DeviceKey,
    #[serde(with = "StoredCapability")] Capability,
    Uuid,
    Vec<Cell>,
);

#[derive(Serialize, Deserialize)]
#[serde(remote = "Capability")]
enum StoredCapability {
    Temperature,
    RelativeHumidity,
    FanSpeed,
    Power,
    Energy,
}

#[derive(Serialize, Deserialize)]
struct Cell(
    #[serde(with = "StoredPhase")] Phase,
    #[serde(with = "StoredPurpose")] Purpose,
    #[serde(with = "StoredSampling")] Sampling,
);

#[derive(Serialize, Deserialize)]
#[serde(remote = "Phase")]
enum StoredPhase {
    Idle,
    Preparation,
    Print,
    Pause,
    Fault,
    Cooldown,
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Purpose")]
enum StoredPurpose {
    History,
    PreEvent,
    Detector,
    Archive,
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Sampling")]
enum StoredSampling {
    Off,
    IntervalSeconds(NonZeroU32),
    OnChange,
    Full,
}

fn cells(schedule: &Schedule) -> Vec<Cell> {
    schedule
        .iter()
        .map(|(&(phase, purpose), &sampling)| Cell(phase, purpose, sampling))
        .collect()
}

pub(super) fn encode(
    config: &Configuration,
    archives: &[SavedRule],
) -> Result<String, sqlx::Error> {
    let document = Document::V1 {
        workshop: cells(&config.workshop),
        retention: config.retention.clone(),
        archives: archives.to_vec(),
        profiles: config
            .profiles
            .iter()
            .map(|(&id, profile)| (id.into(), profile.name.clone(), cells(&profile.schedule)))
            .collect(),
        assignments: config
            .assignments
            .iter()
            .map(|(&device, &id)| (device.into(), id.into()))
            .collect(),
        devices: config
            .devices
            .iter()
            .map(|(&device, schedule)| (device.into(), cells(schedule)))
            .collect(),
        series: config
            .series
            .iter()
            .map(|(&series, schedule)| {
                SeriesOverride(
                    Device::from(series).into(),
                    series.capability,
                    series.channel.into(),
                    cells(schedule),
                )
            })
            .collect(),
    };
    serde_json::to_string(&document).map_err(|error| sqlx::Error::Encode(Box::new(error)))
}

#[derive(Debug, thiserror::Error)]
#[error("duplicate capture policy key")]
struct DuplicateKey;

fn check_unique<T>(replaced: Option<T>) -> Result<(), sqlx::Error> {
    if replaced.is_some() {
        return Err(sqlx::Error::Decode(Box::new(DuplicateKey)));
    }
    Ok(())
}

fn schedule(cells: Vec<Cell>) -> Result<Schedule, sqlx::Error> {
    let mut schedule = Schedule::new();
    for Cell(phase, purpose, sampling) in cells {
        check_unique(schedule.insert((phase, purpose), sampling))?;
    }
    Ok(schedule)
}

pub(super) fn decode(text: &str) -> Result<(Configuration, Vec<SavedRule>), sqlx::Error> {
    let Document::V1 {
        workshop,
        profiles,
        assignments,
        devices,
        series,
        archives,
        retention,
    } = serde_json::from_str(text).map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
    let mut config = Configuration {
        retention,
        workshop: schedule(workshop)?,
        ..Configuration::default()
    };
    for (id, name, cells) in profiles {
        let profile = Profile {
            name,
            schedule: schedule(cells)?,
        };
        check_unique(config.profiles.insert(id.into(), profile))?;
    }
    for (device, id) in assignments {
        check_unique(config.assignments.insert(device.into(), id.into()))?;
    }
    for (device, cells) in devices {
        check_unique(config.devices.insert(device.into(), schedule(cells)?))?;
    }
    for SeriesOverride(device, capability, channel, cells) in series {
        let Device {
            source,
            generation,
            device,
        } = device.into();
        let key = Series {
            source,
            generation,
            device,
            capability,
            channel: channel.into(),
        };
        check_unique(config.series.insert(key, schedule(cells)?))?;
    }
    crate::capture::validate_configuration(&config)
        .and_then(|()| crate::capture::choices::validate(&config, archives.iter().map(|s| &s.rule)))
        .map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
    Ok((config, archives))
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism3d_contracts::observations::capture_v1::{PolicyError, ProfileId};
    use serde_json::{Value, json};

    fn document() -> Value {
        let device = [Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3)];
        let profile = Uuid::from_u128(4);
        json!({
            "version": "V1",
            "workshop": [["Idle", "History", {"IntervalSeconds": 17}]],
            "profiles": [[profile, "  Étude  ", [["Preparation", "Detector", "OnChange"]]]],
            "assignments": [[device, profile]],
            "devices": [[device, []]],
            "series": [[device, "Energy", Uuid::from_u128(5), [
                ["Print", "Archive", "Full"], ["Fault", "PreEvent", "Off"]
            ]]]
        })
    }

    #[test]
    fn version_one_preserves_identity_and_sparse_choices_at_every_layer() {
        let series = Series {
            source: Uuid::from_u128(1).into(),
            generation: Uuid::from_u128(2).into(),
            device: Uuid::from_u128(3).into(),
            capability: Capability::Energy,
            channel: Uuid::from_u128(5).into(),
        };
        let id = ProfileId::from(Uuid::from_u128(4));
        let profile = Profile {
            name: "  Étude  ".into(),
            schedule: [((Phase::Preparation, Purpose::Detector), Sampling::OnChange)].into(),
        };
        let config = Configuration {
            retention: Rules::default(),
            workshop: [(
                (Phase::Idle, Purpose::History),
                Sampling::IntervalSeconds(NonZeroU32::new(17).unwrap()),
            )]
            .into(),
            profiles: [(id, profile)].into(),
            assignments: [(series.into(), id)].into(),
            devices: [(series.into(), Schedule::new())].into(),
            series: [(
                series,
                [
                    ((Phase::Print, Purpose::Archive), Sampling::Full),
                    ((Phase::Fault, Purpose::PreEvent), Sampling::Off),
                ]
                .into(),
            )]
            .into(),
        };
        assert_eq!(
            decode(&document().to_string()).unwrap(),
            (config.clone(), vec![])
        );
        assert_eq!(
            serde_json::from_str::<Value>(&encode(&config, &[]).unwrap()).unwrap(),
            document()
        );
    }

    #[test]
    fn an_empty_policy_round_trips_without_inventing_defaults() {
        let empty = Configuration::default();
        assert_eq!(
            decode(&encode(&empty, &[]).unwrap()).unwrap(),
            (empty, vec![])
        );
    }

    #[test]
    fn a_device_override_stays_with_its_source_generation() {
        let (mut config, rules) = decode(&document().to_string()).unwrap();
        let device = Device {
            source: Uuid::from_u128(1).into(),
            generation: Uuid::from_u128(6).into(),
            device: Uuid::from_u128(3).into(),
        };
        let schedule = [((Phase::Pause, Purpose::History), Sampling::Off)].into();
        config.devices.insert(device, schedule);
        assert_eq!(
            decode(&encode(&config, &rules).unwrap()).unwrap(),
            (config, rules)
        );
    }

    #[test]
    fn duplicate_map_keys_cannot_replace_earlier_choices() {
        for field in ["workshop", "profiles", "assignments", "devices", "series"] {
            let mut record = document();
            let rows = record[field].as_array_mut().unwrap();
            rows.push(rows[0].clone());
            assert!(matches!(decode(&record.to_string()),
                Err(sqlx::Error::Decode(error)) if error.is::<DuplicateKey>()));
        }
    }

    #[test]
    fn incomplete_or_unrecognized_documents_are_not_treated_as_empty() {
        for field in [
            "version",
            "workshop",
            "profiles",
            "assignments",
            "devices",
            "series",
        ] {
            let mut record = document();
            record.as_object_mut().unwrap().remove(field);
            assert!(matches!(
                decode(&record.to_string()),
                Err(sqlx::Error::Decode(_))
            ));
        }
        for (pointer, value) in [
            ("/version", json!("V2")),
            ("/devices/0/0/1", json!("invalid")),
            ("/series/0/1", json!("unknown")),
            ("/workshop/0/2/IntervalSeconds", json!(0)),
        ] {
            let mut record = document();
            *record.pointer_mut(pointer).unwrap() = value;
            assert!(matches!(
                decode(&record.to_string()),
                Err(sqlx::Error::Decode(_))
            ));
        }
    }

    #[test]
    fn malformed_or_ambiguous_json_is_rejected() {
        for text in [
            "{",
            r#"{"version":"V1","workshop":[],"profiles":[],"assignments":[],"devices":[],"series":[],"series":[]}"#,
            r#"{"version":"V1","workshop":[],"profiles":[],"assignments":[],"devices":[],"series":[],"extra":[]}"#,
        ] {
            assert!(
                matches!(decode(text), Err(sqlx::Error::Decode(error)) if error.is::<serde_json::Error>())
            );
        }
    }

    #[test]
    fn a_broken_profile_is_a_policy_error_on_read() {
        for (pointer, value, expected) in [
            ("/profiles", json!([]), PolicyError::MissingProfile),
            ("/profiles/0/1", json!(" "), PolicyError::InvalidName),
        ] {
            let mut record = document();
            *record.pointer_mut(pointer).unwrap() = value;
            assert!(matches!(decode(&record.to_string()),
                Err(sqlx::Error::Decode(error)) if error.downcast_ref() == Some(&expected)));
        }
    }
}
