//! Public byte boundary of the Observations owner, not a grant to a session.

use std::io::{Read, Write};

use chrono::{DateTime, TimeDelta, Utc};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use prism3d_contracts::observations::measurements_v1::{
    Capability, Finite, Observation, Quality, Reading, Resource, Series, TimeRange, Unit,
};
use prism3d_contracts::storage::objects_v1::Content;
use prism3d_observations::{
    GraphBinding,
    archive::{Chunk, ChunkError, ChunkKey, MAX_BYTES, MAX_RECORDS},
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(seconds, 0).unwrap()
}

fn key(capability: Capability) -> ChunkKey {
    let resource = match capability {
        Capability::Temperature | Capability::FanSpeed => {
            Resource::Machine(Uuid::from_u128(1).into())
        }
        _ => Resource::Place(Uuid::from_u128(2).into()),
    };
    ChunkKey {
        archive: Uuid::from_u128(3),
        ordinal: 0,
        binding: GraphBinding {
            resource,
            revision: Uuid::from_u128(4).into(),
            series: Series {
                source: Uuid::from_u128(5).into(),
                generation: Uuid::from_u128(6).into(),
                device: Uuid::from_u128(7).into(),
                capability,
                channel: Uuid::from_u128(8).into(),
            },
        },
        range: TimeRange::new(at(0), at(600)).unwrap(),
    }
}

fn row(key: ChunkKey, id: u128, reading: Reading) -> Observation {
    Observation {
        series: key.binding.series,
        id: Uuid::from_u128(id).into(),
        observed_at: DateTime::from_timestamp(59, 1_000_000_123).unwrap(),
        reading,
    }
}

#[test]
fn independent_print_and_dryer_chunks_preserve_ties_late_inputs_and_outages() {
    for (capability, unit) in [
        (Capability::Temperature, Unit::Celsius),
        (Capability::FanSpeed, Unit::Percent),
        (Capability::Power, Unit::Watts),
        (Capability::Energy, Unit::KilowattHours),
        (Capability::RelativeHumidity, Unit::Percent),
    ] {
        let key = key(capability);
        let estimated = Reading::Available {
            value: Finite::new(0.1_f64.next_up()).unwrap(),
            target: Finite::new(-0.0),
            quality: Quality::Estimated,
        };
        let measured = Reading::Available {
            value: Finite::new(0.0).unwrap(),
            target: None,
            quality: Quality::Measured,
        };
        let mut inputs = [
            row(key, 1, estimated),
            row(key, 2, Reading::Unavailable),
            row(key, 3, measured),
        ];
        inputs[2].observed_at = at(0);
        let chunk = Chunk::encode(key, &inputs).unwrap();
        let reopened = Chunk::decode(key, chunk.content(), chunk.bytes()).unwrap();
        assert_eq!(reopened, inputs);
        assert_eq!(reopened[0].series.capability.unit(), unit);
        let Reading::Available {
            target: Some(target),
            ..
        } = reopened[0].reading
        else {
            panic!("missing target");
        };
        assert_eq!(target.get().to_bits(), (-0.0_f64).to_bits());
    }
}

#[test]
fn a_valid_frame_cannot_be_substituted_for_another_archive_binding_or_interval() {
    let key = key(Capability::Power);
    let chunk = Chunk::encode(key, &[row(key, 1, Reading::Unavailable)]).unwrap();
    let other = Uuid::from_u128(99);
    let mut revision = key;
    revision.binding.revision = other.into();
    let mut source = key;
    source.binding.series.source = other.into();
    let mut generation = key;
    generation.binding.series.generation = other.into();
    let mut device = key;
    device.binding.series.device = other.into();
    let mut channel = key;
    channel.binding.series.channel = other.into();
    for different in [
        ChunkKey {
            archive: other,
            ..key
        },
        ChunkKey { ordinal: 1, ..key },
        ChunkKey {
            range: TimeRange::new(at(0), at(610)).unwrap(),
            ..key
        },
        revision,
        source,
        generation,
        device,
        channel,
    ] {
        assert!(matches!(
            Chunk::decode(different, chunk.content(), chunk.bytes()),
            Err(ChunkError::WrongChunk)
        ));
    }
}

#[test]
fn a_bad_record_rejects_the_entire_chunk_instead_of_publishing_a_prefix() {
    let key = key(Capability::Temperature);
    let first = row(key, 1, Reading::Unavailable);
    let mut wrong = row(key, 2, Reading::Unavailable);
    wrong.series.channel = Uuid::from_u128(100).into();
    let mut late = row(key, 3, Reading::Unavailable);
    late.observed_at = key.range.end();
    for invalid in [first, wrong, late] {
        assert!(matches!(
            Chunk::encode(key, &[first, invalid]),
            Err(ChunkError::InvalidRecord)
        ));
    }
    assert!(matches!(Chunk::encode(key, &[]), Err(ChunkError::Empty)));
    let anonymous = ChunkKey {
        archive: Uuid::nil(),
        ..key
    };
    assert!(matches!(
        Chunk::encode(anonymous, &[first]),
        Err(ChunkError::WrongChunk)
    ));
    let long = TimeRange::new(at(0), at(3600) + TimeDelta::nanoseconds(1)).unwrap();
    assert!(matches!(
        Chunk::encode(ChunkKey { range: long, ..key }, &[first]),
        Err(ChunkError::Limit)
    ));
}

fn digest(bytes: &[u8]) -> Content {
    Content {
        bytes: bytes.len() as u64,
        sha256: Sha256::digest(bytes).into(),
    }
}

fn gzip(body: &[u8]) -> Vec<u8> {
    let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
    gzip.write_all(body).unwrap();
    gzip.finish().unwrap()
}

fn unpack(chunk: &Chunk) -> Vec<u8> {
    let mut plain = Vec::new();
    GzDecoder::new(chunk.bytes())
        .read_to_end(&mut plain)
        .unwrap();
    plain
}

#[test]
fn a_torn_member_or_appended_bytes_do_not_hide_behind_an_intact_first_frame() {
    let key = key(Capability::Power);
    let sample = row(key, 1, Reading::Unavailable);
    let chunk = Chunk::encode(key, &[sample]).unwrap();
    let bytes = chunk.bytes();
    assert_eq!(chunk.content(), digest(bytes));
    let next = ChunkKey { ordinal: 1, ..key };
    let adjacent = Chunk::encode(next, &[sample]).unwrap();
    let truncated = &bytes[..bytes.len() - 1];
    let extra = [bytes, adjacent.bytes()].concat();
    assert!(matches!(
        Chunk::decode(key, digest(truncated), truncated),
        Err(ChunkError::Compression(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof
    ));
    assert!(matches!(
        Chunk::decode(key, digest(&extra), &extra),
        Err(ChunkError::Unverified)
    ));
    assert!(matches!(
        Chunk::decode(key, adjacent.content(), bytes),
        Err(ChunkError::Unverified)
    ));
    assert_eq!(
        Chunk::decode(next, adjacent.content(), adjacent.bytes()).unwrap(),
        [sample]
    );
}

#[test]
fn the_record_ceiling_keeps_exactly_one_page_even_when_timestamps_tie() {
    let key = key(Capability::Temperature);
    assert_eq!(MAX_RECORDS, 4096);
    let rows: Vec<_> = (1..=4097)
        .map(|i| row(key, i, Reading::Unavailable))
        .collect();
    let chunk = Chunk::encode(key, &rows[..4096]).unwrap();
    assert_eq!(
        Chunk::decode(key, chunk.content(), chunk.bytes()).unwrap(),
        rows[..4096]
    );
    assert!(matches!(Chunk::encode(key, &rows), Err(ChunkError::Limit)));
    let mut raw = unpack(&chunk);
    raw.extend_from_slice(b"[\"00000000-0000-0000-0000-000000001001\",[60,0],null]\n");
    let oversized = gzip(&raw);
    assert!(matches!(
        Chunk::decode(key, digest(&oversized), &oversized),
        Err(ChunkError::Limit)
    ));
}

#[test]
fn both_compressed_and_decoded_size_are_bounded() {
    let key = key(Capability::Power);
    let large = vec![0; 1024 * 1024 + 1];
    let packed = gzip(&large);
    assert!(packed.len() < MAX_BYTES);
    for bytes in [&large, &packed] {
        assert!(matches!(
            Chunk::decode(key, digest(bytes), bytes),
            Err(ChunkError::Limit)
        ));
    }
}

#[test]
fn a_verified_object_still_needs_a_nonempty_valid_record_sequence() {
    let key = key(Capability::Temperature);
    let chunk = Chunk::encode(key, &[row(key, 1, Reading::Unavailable)]).unwrap();
    let data = unpack(&chunk);
    let header = data.split_inclusive(|b| *b == b'\n').next().unwrap();
    let read = |body: &[u8]| {
        let bytes = gzip(body);
        Chunk::decode(key, digest(&bytes), &bytes)
    };
    assert!(matches!(read(header), Err(ChunkError::Empty)));
    assert!(matches!(
        read(&data[..data.len() - 1]),
        Err(ChunkError::Unverified)
    ));
    let id = Uuid::from_u128(2);
    let unknown = format!("[\"{id}\",[0,0],[0,null,\"Unknown\"]]\n");
    assert!(matches!(
        read(&[data.as_slice(), unknown.as_bytes()].concat()),
        Err(ChunkError::Json(error)) if error.is_data()
    ));
    for invalid in [
        format!(
            "[\"{id}\",[0,0],[{},null,\"Measured\"]]\n",
            f64::INFINITY.to_bits()
        ),
        format!(
            "[\"{id}\",[0,0],[0,{},\"Estimated\"]]\n",
            f64::NAN.to_bits()
        ),
        format!("[\"{id}\",[0,1000000000],null]\n"),
        format!("[\"{id}\",[600,0],null]\n"),
        "[\"00000000-0000-0000-0000-000000000001\",[0,0],null]\n".into(),
    ] {
        assert!(matches!(
            read(&[data.as_slice(), invalid.as_bytes()].concat()),
            Err(ChunkError::InvalidRecord)
        ));
    }
}

#[test]
fn v1_energy_records_have_a_stable_wire_shape_and_require_the_right_unit() {
    let key = key(Capability::Energy);
    let value = Reading::Available {
        value: Finite::new(1.0).unwrap(),
        target: None,
        quality: Quality::Measured,
    };
    let input = row(key, 9, value);
    let chunk = Chunk::encode(key, &[input]).unwrap();
    let bytes = unpack(&chunk);
    let mut lines = bytes.split(|b| *b == b'\n');
    let header: serde_json::Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
    assert_eq!(header["version"], 1);
    assert_eq!(header["capability"], "Energy");
    assert_eq!(header["unit"], "KilowattHours");
    assert_eq!(header["source"], "00000000-0000-0000-0000-000000000005");
    assert_eq!(header["device"], "00000000-0000-0000-0000-000000000007");
    assert_eq!(header["channel"], "00000000-0000-0000-0000-000000000008");
    assert_eq!(
        header["resource"],
        serde_json::json!({"Place": "00000000-0000-0000-0000-000000000002"})
    );
    let body = lines.next().unwrap();
    let tuple: serde_json::Value = serde_json::from_slice(body).unwrap();
    assert_eq!(
        tuple,
        serde_json::json!([
            "00000000-0000-0000-0000-000000000009",
            [59, 1_000_000_123],
            [4_607_182_418_800_017_408u64, null, "Measured"]
        ])
    );
    for (field, wrong) in [
        ("version", serde_json::json!(2)),
        ("unit", serde_json::json!("Watts")),
    ] {
        let mut changed = header.clone();
        changed[field] = wrong;
        let mut payload = serde_json::to_vec(&changed).unwrap();
        payload.push(b'\n');
        payload.extend_from_slice(body);
        payload.push(b'\n');
        let invalid = gzip(&payload);
        assert!(matches!(
            Chunk::decode(key, digest(&invalid), &invalid),
            Err(ChunkError::WrongChunk)
        ));
    }
}

#[test]
fn full_fidelity_print_and_dryer_frames_reopen_with_exact_evidence() {
    for (capability, cadence, seconds, expected) in [
        (Capability::Temperature, 2, 600, 300),
        (Capability::Temperature, 2, 3600, 1800),
        (Capability::Power, 15, 600, 40),
        (Capability::Power, 15, 3600, 240),
    ] {
        let mut key = key(capability);
        key.range = TimeRange::new(at(0), at(seconds)).unwrap();
        let mut inputs = Vec::new();
        for second in (0..seconds).step_by(cadence) {
            let tick = second / cadence as i64;
            let quality = if tick % 10 == 0 {
                Quality::Estimated
            } else {
                Quality::Measured
            };
            let reading = if second == 120 {
                Reading::Unavailable
            } else {
                Reading::Available {
                    value: Finite::new(20.0 + (tick % 41) as f64 / 100.0).unwrap(),
                    target: (capability == Capability::Temperature)
                        .then(|| Finite::new(215.0).unwrap()),
                    quality,
                }
            };
            inputs.push(Observation {
                series: key.binding.series,
                id: Uuid::new_v5(&key.archive, &second.to_le_bytes()).into(),
                observed_at: at(second) + TimeDelta::nanoseconds(123_456_789),
                reading,
            });
        }
        let chunk = Chunk::encode(key, &inputs).unwrap();
        assert_eq!(inputs.len(), expected);
        let plain = unpack(&chunk);
        let reopened = Chunk::decode(key, chunk.content(), chunk.bytes()).unwrap();
        assert_eq!(reopened, inputs);
        println!(
            "{capability:?} {seconds}s: {expected} records, {} decoded bytes, {} stored bytes",
            plain.len(),
            chunk.content().bytes
        );
    }
}
