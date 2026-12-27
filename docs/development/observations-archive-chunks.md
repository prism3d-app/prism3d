# Observations archive chunks

The [owner codec](../../observations/service/src/archive.rs) implements the
byte boundary of [#620](https://github.com/prism3d-app/prism3d/issues/620).
It has no database, filesystem, network or equipment access. The input is
normalized `Observation` evidence, not graph points, protocol payloads,
G-code or a sliced file.

This is **not** an archive publication or authorization API. The owner must
resolve the session, binding revision, permitted interval and effective
[capture policy](observations-capture-v1.md) before selecting evidence.
An archive ID, chunk key, checksum or successful decode grants no access.
Only a separate owner record can say whether all required chunks, purpose
selections and gaps are accounted for. A captured outage is valid evidence;
missing capture is not an outage.

## Format and bounds

One logical [Storage object](storage-objects-v1.md) contains exactly one
gzip member (writer level 6). It has no dependency on an earlier member.
The compressed length and SHA-256 form the `Content` for reservation and
subsequent verification. Reopen with that independently retained content
and the expected `ChunkKey`. Do not derive either from the object being
checked or assume that re-encoding will always produce the same bytes.

The uncompressed form is UTF-8 JSON Lines with a final newline:

1. The exact [v1 header](../../observations/service/src/archive/wire.rs)
   binds a non-nil archive UUID, chunk ordinal, machine or place, binding
   revision, source, generation, device, channel, capability, unit and
   half-open UTC interval. The reader compares the complete header against
   the expected deterministic encoding. A change to header field order or
   spelling requires a format version, not a silent reinterpretation.
2. Each subsequent line is `[observation_id,[seconds,nanos],reading]`.
   `null` is an explicit outage. Otherwise `reading` is
   `[value_bits,target_bits_or_null,quality]`, where the two bit fields
   are unsigned 64-bit integers representing finite binary64 values.
   Never pass them through a JavaScript number. This preserves signed
   zero, subnormals and actual precision, including the distinction
   between an absent target and a target of zero. `Measured` and
   `Estimated` are distinct. Timestamps use the same seconds and
   fractional nanoseconds as the owner journal, including leap seconds.
3. Preserve delivery order, including equal timestamps and late arrivals.
   Each frame covers one series; observations outside the interval, for a
   different series or with repeated IDs are rejected at encoding. Reopen
   validates every record before returning any. Reject an empty frame,
   trailing bytes, a second gzip member, a torn trailer or a mismatched
   key. The ordinal permits more than one chunk in the same time window.

One frame holds at most 4,096 records (one v1 replay page), one hour of
event time, and 1 MiB each of compressed and decoded data. The decoder
probes one extra byte to detect overflow. These are per-frame work guards,
not sampling defaults or a quota. A caller must split at a record boundary
and retain the remainder, never truncate. Limit total decoded work and time
across frames separately; do not restart a request's budget per object.

## Evidence

The [file benchmark](observations-benchmark.md#archive) compared JSONL
and fixed-width gzip at 10 and 60 minutes. The fixed 16-byte representation
only covers scaled integer fixtures. It cannot represent the normalized
timestamps, input identity, precision, quality and optional targets above.
JSONL/gzip kept comparable compressed size on the original print without
requiring an extrapolation from that simplified binary layout.

The [full-record test](../../observations/service/tests/archive.rs)
measures one series at a time with deterministic version-5 UUIDs, fractional
timestamps, one outage, every tenth tick estimated except the outage,
and a target on the temperature series. Release build on macOS arm64,
Rust 1.99.1, `flate2` 1.1.11. These are generated data, not measurements
of a workshop, database, controller cache or managed allocation.

| Series | Seconds | Records | Decoded bytes | Stored bytes |
| --- | ---: | ---: | ---: | ---: |
| Temperature, 2 s | 600 | 300 | 33,383 | 9,247 |
| Temperature, 2 s | 3,600 | 1,800 | 199,834 | 51,040 |
| Power, 15 s | 600 | 40 | 4,210 | 1,666 |
| Power, 15 s | 3,600 | 240 | 23,404 | 7,478 |

```sh
cargo test --locked --release -p prism3d-observations --test archive -- --nocapture
MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test installation_snapshots
MACHINES_TEST_ENGINE=postgres cargo test --locked -p prism3d --test installation_snapshots
```

The mixed-engine [snapshot tests](../../crates/prism3d/tests/installation_snapshots.rs)
stage, verify and publish a real chunk through Storage. They compare
its pinned bytes and reopened observations after a live-reference release
and verify a live read from the original reference after tier transfer
and source retirement. The Observations session inventory in this suite
is still a fixture. These tests do not prove durable finalization, expiry,
reconciliation across owner commits or installed snapshot participation.
