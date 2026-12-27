# Observations archive chunks

The [owner codec](../../observations/service/src/archive.rs) implements the
byte boundary of [#620](https://github.com/prism3d-app/prism3d/issues/620).
It has no database, filesystem, network or equipment access. The input is
normalized `Observation` evidence, not graph points, protocol payloads,
G-code or a sliced file.

The codec alone does not publish or authorize an archive. The owner must
resolve the session, binding revision, permitted interval and effective
[capture policy](observations-capture-v1.md) before selecting evidence.
An archive ID, chunk key, checksum or successful decode grants no access.
Only a separate owner record can say whether all required chunks, purpose
selections and gaps are accounted for. A captured outage is valid evidence;
missing capture is not an outage.

## Session publication

The [archive port](../../observations/service/src/archive/publication.rs)
is for the trusted release, not a user or a producer. Bind the Observations
Storage namespace on each start and hold the installation writer guard
through mutations. Do not save the grant. Schema 6 keeps the
[session journal](../../observations/service/src/store/archives.rs) in the
same installation history as the recorder.

1. Pass `prepare` a sealed selection from the capture adapter. It must
   account for all requested series, binding intervals, configured outcomes
   and any gaps. Supply Machines' `RecordedPrint` (also for an external job)
   or Filament's session ID and place. The Machines configuration revision
   and the measurement binding revision are independent. Neither a filename
   nor an attempt qualifies. A completion-only record cannot have a failed
   or interrupted outcome.
2. The intent fixes the session, archive ID, destination, ordered frame
   headers and compressed contents by length and digest, not a second copy
   of the samples. At most 4,096 frame descriptors and 4,096 gap intervals
   fit a plan. Never trim a plan to fit. `selection` recovers it by the
   original session evidence. Reusing either identity for a different plan
   conflicts, including after expiry.
3. Call `stage` with each exact chunk. Its first v1 write ID is UUIDv5 with the
   archive UUID as namespace and the four big-endian ordinal bytes as name.
   Retry the same reservation after a lost response. Reuse an existing
   stage or verified candidate; never restage different bytes. Keep the
   source available until verification. A refusal such as insufficient
   quota leaves the intent pending, not a smaller successful archive.
4. `finalize` reconciles each write, publishes verified candidates and
   reopens every live reference through Storage. It checks the exact length,
   digest, header and decoded records one frame at a time. Only then does
   one transaction link the full ordered object set. After interruption,
   repeat with the same ID. A readable prefix never appears in `published`
   or in snapshot inventory. A finalized archive can still have gaps:
   disabled, interrupted, sampled or capacity-limited capture is distinct
   from an explicit outage and from the job's outcome.
5. Read one ordinal through its original logical reference, not the original
   location. Only linked objects are eligible for tiering. `expire` first
   commits a tombstone retaining the exact references. Each publication
   has a single release request keyed by its object UUID in the release
   namespace. Retry the entire release list after a lost reply. Expiry does
   not delete the session, expire measurements or release a snapshot pin.

This boundary does not decide which provisional warm-up, pre-event or
policy-selected inputs enter a session. It cannot infer an omitted series
or gap from compressed bytes. The session adapter, recovery of unfinished
input selection, expiry scheduling and user-facing permission checks remain
separate work under [#620](https://github.com/prism3d-app/prism3d/issues/620).

### Interrupted and discarded writes

Do not retry I/O on a Storage write that still reports `Uncertain`. Under
exclusive deployment custody, after draining the old writer, the trusted
adapter can call `recover_archive_stage` with the original chunk. A known
reservation, stage or publication keeps its ID. For an unresolved stage,
Storage must **irrevocably abandon** the original write before the owner
can advance its attempt counter. A lost abandonment reply does not advance
it. The replacement uses UUIDv5 with the original write ID as namespace
and the journaled, positive, big-endian u32 attempt number as name. The
frame, archive, ordinal and destination do not change. The old candidate
cannot publish, but its bytes can still count against quota. No reset,
overwrite or capacity refund is assumed.

If the selection cannot be completed, `discard_archive` under the same
exclusion closes the pending plan first. This and finalization compete for
the same unlinked row. If finalization won, use ordinary expiry. Otherwise
reconcile the original write receipts: release each exact published object,
abandon outstanding candidates and skip never-reserved or already abandoned
writes. Resume a partial cleanup by repeating the same discard. Storage
retains its own proofs and is solely responsible for physical reclamation.

## Schema 6 recovery

**Do not roll back just the executable.** On both engines, opening the
Observations store migrates it, even with capture disabled. Once migration
6 commits, the previous owner rejects the extra table even if it is empty.
An interrupted admission before commit rolls back the transaction; a
failure in another component after commit does not.

1. Before upgrade, drain writers and verify a coordinated, compatible
   [recovery point](snapshots-v1.md#copy-release-and-recovery) for the
   whole release. Keep its build, all owner images, exact managed bytes,
   prerequisites and independent installation history evidence. If rollback
   is required and that point is unavailable, do not start the upgrade.
2. Prefer forward recovery. Keep writers, replay, publication, transfer
   and reclamation fenced. Preserve the failed installation unchanged.
   Use a schema-6-compatible build, check migrations and independent
   lineage, and reconcile each intent, publication, release and pin against
   Storage. Check a fresh owner image and its inventory before resuming.
   Never drop the archive table or edit migration receipts to force startup.
3. If forward recovery is impossible, restore the verified pre-upgrade
   point **separately** with its matching build. Do not pair an old owner
   with a newer Storage catalog. Preserve the newer databases, staged files
   and objects. Account for all post-cut writes, including new readings,
   session links and pending releases. Reconcile differences and record
   explicit operator decisions about any unrecoverable gaps before cutover.
   Rotate divergent history, invalidate old grants and keys, and keep
   cleanup and replay blocked while any reference or hold is unresolved.

The [owner rehearsal](../../observations/service/tests/snapshots/upgrade.rs)
uses the first five migrations, checks rejection of schema 6 by that
migration set, restores a separate pre-upgrade image, then reopens the
newer store and verifies its post-upgrade references. It does not simulate
a full installation rollback or authorize a release cutover.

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
cargo test --locked -p prism3d-observations --test snapshots
MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test installation_snapshots
MACHINES_TEST_ENGINE=postgres cargo test --locked -p prism3d --test installation_snapshots
```

The mixed-engine [snapshot tests](../../crates/prism3d/tests/installation_snapshots.rs)
stage, verify and publish a real chunk through Storage. They compare
its pinned bytes and reopened observations after a live-reference release
and verify a live read from the original reference after tier transfer
and source retirement. The interrupted-stage test uses the selected engine
for both the Observations and Storage databases and a local object root.
The mixed Workshop tests use the opposite engine to Machines for these
two owners. The owner tests also interrupt verification, publication
and release, reopen a two-frame session after restart and compare its gaps
and live object IDs in a restored image after the original link expired.
These are disposable software tests, not installed release activation.
