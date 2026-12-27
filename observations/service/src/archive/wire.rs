//! Version 1: an exact header line and one JSON tuple per observation.
//! Numeric evidence uses IEEE 754 bits, not display precision or decimal parsing.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{
    Capability, Finite, Observation, Quality, Reading, Resource, Series, TimeRange, Unit,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ChunkError, ChunkKey};

#[derive(Serialize, Deserialize)]
enum Owner {
    Machine(Uuid),
    Place(Uuid),
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Capability")]
enum Kind {
    Temperature,
    RelativeHumidity,
    FanSpeed,
    Power,
    Energy,
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Unit")]
enum Units {
    Celsius,
    Percent,
    Watts,
    KilowattHours,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Header {
    version: u8,
    archive: Uuid,
    ordinal: u32,
    resource: Owner,
    revision: Uuid,
    source: Uuid,
    generation: Uuid,
    device: Uuid,
    channel: Uuid,
    #[serde(with = "Kind")]
    capability: Capability,
    #[serde(with = "Units")]
    unit: Unit,
    from: (i64, u32),
    until: (i64, u32),
}

pub(super) fn stamp(at: DateTime<Utc>) -> (i64, u32) {
    (at.timestamp(), at.timestamp_subsec_nanos())
}

pub(super) fn header(key: ChunkKey) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec(&Header::from(key))
}

impl From<ChunkKey> for Header {
    fn from(key: ChunkKey) -> Self {
        let series = key.binding.series;
        let resource = match key.binding.resource {
            Resource::Machine(machine) => Owner::Machine(machine.into()),
            Resource::Place(place) => Owner::Place(place.into()),
        };
        Header {
            version: 1,
            archive: key.archive,
            ordinal: key.ordinal,
            resource,
            revision: key.binding.revision.into(),
            source: series.source.into(),
            generation: series.generation.into(),
            device: series.device.into(),
            channel: series.channel.into(),
            capability: series.capability,
            unit: series.capability.unit(),
            from: stamp(key.range.start()),
            until: stamp(key.range.end()),
        }
    }
}

pub(super) fn range(from: (i64, u32), until: (i64, u32)) -> Result<TimeRange, ChunkError> {
    DateTime::from_timestamp(from.0, from.1)
        .zip(DateTime::from_timestamp(until.0, until.1))
        .and_then(|(start, end)| TimeRange::new(start, end))
        .ok_or(ChunkError::WrongChunk)
}

impl TryFrom<Header> for ChunkKey {
    type Error = ChunkError;

    fn try_from(value: Header) -> Result<Self, Self::Error> {
        if value.version != 1 || value.unit != value.capability.unit() {
            return Err(ChunkError::WrongChunk);
        }
        let resource = match value.resource {
            Owner::Machine(id) => Resource::Machine(id.into()),
            Owner::Place(id) => Resource::Place(id.into()),
        };
        Ok(Self {
            archive: value.archive,
            ordinal: value.ordinal,
            range: range(value.from, value.until)?,
            binding: crate::GraphBinding {
                resource,
                revision: value.revision.into(),
                series: Series {
                    source: value.source.into(),
                    generation: value.generation.into(),
                    device: value.device.into(),
                    channel: value.channel.into(),
                    capability: value.capability,
                },
            },
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Quality")]
enum Evidence {
    Measured,
    Estimated,
}

#[derive(Serialize, Deserialize)]
struct Value(u64, Option<u64>, #[serde(with = "Evidence")] Quality);

#[derive(Serialize, Deserialize)]
struct Record(Uuid, (i64, u32), Option<Value>);

pub(super) fn append(data: &mut Vec<u8>, row: &Observation) -> serde_json::Result<()> {
    let bits = |n: Finite| n.get().to_bits();
    let reading = match row.reading {
        Reading::Unavailable => None,
        Reading::Available {
            value,
            target,
            quality,
        } => Some(Value(bits(value), target.map(bits), quality)),
    };
    let record = Record(row.id.into(), stamp(row.observed_at), reading);
    serde_json::to_writer(&mut *data, &record)?;
    data.push(b'\n');
    Ok(())
}

pub(super) fn decode(series: Series, line: &[u8]) -> Result<Observation, ChunkError> {
    let Record(id, (seconds, nanos), value) = serde_json::from_slice(line)?;
    let finite = |bits| Finite::new(f64::from_bits(bits)).ok_or(ChunkError::InvalidRecord);
    let reading = match value {
        Some(Value(value, target, quality)) => Reading::Available {
            value: finite(value)?,
            target: target.map(finite).transpose()?,
            quality,
        },
        None => Reading::Unavailable,
    };
    Ok(Observation {
        series,
        id: id.into(),
        observed_at: DateTime::from_timestamp(seconds, nanos).ok_or(ChunkError::InvalidRecord)?,
        reading,
    })
}
