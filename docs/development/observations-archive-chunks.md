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

## Selecting a session

The [recorder](../../observations/service/src/capture/sessions.rs) keeps
the decision about **which** inputs belong to an attempt separate from
the decision to **publish** it. Only the trusted release may supply
verified bindings, attempt identity, policy, time bounds and a terminal
owner record. Neither an archive ID nor a recording threshold is a grant.

1. Call `Recorder::provision` at the start of preparation with the stable
   Machines job and machine configuration revision, or the Filament drying
   session and place. There is no filename or dispatch association. Supply
   one effective `ArchivePolicy` with the eligible outcomes, destination,
   optional pre-event duration, optional retention and shared record limit.
   This does not open a Storage write or make an attempt appear in print history.
2. Provisioning freezes **only** already selected pre-event readings in
   the requested half-open prefix. Later turnover of the live ring cannot
   change the prefix. Clip each prefix to its binding and registration;
   mark the unavailable portion interrupted. The session itself must fit
   every binding. Supplying the same series twice is ambiguous. Rebinding, even
   with the same visible IDs, invalidates the provisional handle.
3. Continue normal `submit`, `transition` and policy edits, including
   changes without a reading. After delivery settles, call `seal` with the
   exclusive end and terminal outcome. Supply `None` when Machines did not
   record the attempt. A qualifying `RecordedPrint` must match the original
   job and machine configuration even for an externally started print.
   Filament confirms its own exact session and place. Never use a buffered
   reading, first target or heater ramp to decide whether a print qualifies.
4. Sealing checks the recorder epoch, source generation, journal continuity
   and control boundaries in one owner read snapshot. Only committed
   `archive` rows in the session interval are selected, in delivery order.
   Graph expiry, resolution and detector retention do not select inputs.
   Without an eligible record, selected outcome and at least one archival
   receipt there is no plan. Do not publish the pre-event buffer alone.
5. A sealed selection carries the plan and the exact chunks for publication.
   Frames use ten-minute windows for prints and one hour for drying. A late
   input can reopen an earlier window at a new ordinal. The per-frame byte
   and row limits still apply. Never reconstruct a missing sample from
   silence or count a gap as sensor unavailability.

One call accepts at most 64 distinct channels and 524,288 records including
the prefix (the measured long print has 431,048 rows). This is a work
limit, not a default or a Storage reservation. Leave at least one record
for the session itself. The pre-event window cannot exceed one hour.
If the record budget runs out, retain the admitted prefix in channel order
and flag the affected session interval as capacity-limited: late arrivals
make a precise time cutoff unsafe. A policy-off interval is reported even
in silence. Only skips inside the half-open session or requested prefix
count as sampled gaps. Each live stream keeps up to 4,096 distinct event
times per omission history, not the skipped readings. If an older interval
can no longer be proved, report interrupted coverage rather than guessing.

After a recorder restart, re-establish the verified scope and original
attempt settings before provisioning the original interval again. Retained
archive rows are recoverable. The old pre-event ring and sampler are not:
report interrupted coverage before the new registration, not a policy-off
decision. After retirement and generation replacement, supply a new
provisional selection with the independently verified **closed** historical
scope. The old handle remains invalid. Sealing requires the exact registered
resource, binding revision and series in the owner inventory and the
inactive generation. It retains selected rows but marks the interval
interrupted because the old sampling history is no longer live. Do not
reactivate a retired source to recover an attempt. For a previously
prepared plan, use its saved expectations; a different selection cannot
replace it.

### Live printer delivery

Keep the concrete `Arc<PrinterHistory>` from
[printer composition](observations-measurements-v1.md#selecting-the-printer-history-owner).
Pass a clone as `PrinterGraphs` to `Sessions::with_history`. The trusted
release calls `provision_print(&sessions, start)` on that same recorder.
Build `PrintStart` from the committed Machines attempt, its exact open
channel scopes and the release's archive policy. Dedicated printer channels
use the connection revision. Keep the returned `LivePrint` until Machines
commits the terminal facts, then call
`seal_print(&sessions, &live, record, outcome, end)` with the qualified
`RecordedPrint` or `None`. Never infer eligibility from a poll.

Both operations wait for [accepted polls](../../apps/printers/service/src/printers/session/handoff/delivery.rs)
before reading the sampler. A graph notice cannot confirm delivery: the
pre-event ring and archive can advance with graphs off. A full queue or
failed channel taints every window starting at or before the latest loss,
including its requested prefix. A later window may proceed. A recorded
outage is not a delivery failure. The current task can attest only from
its first poll. A replacement cannot finish the original selection or
attest a prefix reaching into its predecessor, even at the same revision.
To cover a host clock rollback, new tasks also refuse windows starting
at or before the latest poll time already seen by this Machines history
owner. This conservative cutoff includes other printers on the same clock.
Each settlement waits at most 30 seconds; a timeout refuses the selection
without cancelling the writer or its admitted commit.

If a poll crosses provisioning, retry `provision_print` with the original
`PrintStart` facts; there is no handle yet. If it crosses sealing, retry
`seal_print` with the same `LivePrint`. Never start a replacement recorder.
Run this work outside printer and configuration locks. The owner checks
delivery and sampler registration again after selection. Neither the sampler
nor the printer fence is held for the archive query, compression or
[publication](#session-publication).
Only the release with installation writer custody can publish; these calls
do not activate capture in a package.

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

Publication cannot infer an omitted series or gap from compressed bytes.
The [release maintenance runner](observations-archive-maintenance.md) is
separate from the recorder, owner events and user-facing routes. It does
not start in an installed package.

### Placement of finalized frames

Each linked frame is an independent Storage version. A verified candidate,
a published prefix of an unfinished selection and a snapshot pin are **not**
live archive membership. Select the ordinal and logical reference from the
complete owner publication, never a Storage listing. A finalized session may
have recorded gaps. Moving its bytes does not change its plan or deadline.

The trusted release holds installation writer custody and uses the same
Observations instance for expiry and placement:

1. Under an explicit owner-approved policy, obtain
   [`authorize_transfer(archive, ordinal, reference)`](../../observations/service/src/archive/placement.rs)
   before reservation or copying. Match the exact object, length and digest.
   Keep the permit until the operation has drained, including late I/O.
   No owner database transaction stays open during Storage work.
2. Drop the copy permit. Reacquire for that exact frame immediately before
   switching and hold through the switch. If expiry won, do not switch.
   Reconcile interrupted work with the original Storage request, not a new
   logical object or a new policy. Storage still checks the grant, policy
   revisions, source and destination. The permit grants no access to bytes.
3. An explicit expiry racing a held frame conflicts. Scheduled expiry and
   release retry each read up to 258 ordered IDs, then claim the first free
   archive under the placement lock. Transfers cannot use the last two slots,
   so even 256 stalled transfers leave room for both queues. The process-local guard
   is not a deployment fence: drain workers before replacement and reacquire
   fresh authority on restart. Physical retirement is a separate decision
   that must still respect every pin and admitted reader.

If expiry wins after verification, finish the ordinary logical release.
New live reads stop; the source and private copy remain charged. Outside
the writer permit, a trusted release with independent evidence of the last
unlink can request [Storage retirement](../../storage/service/README.md#retiring-transferred-bytes)
one physical version at a time, original first. Retry the same transfer,
release and part after interruption with fresh evidence. The expiry worker
neither supplies that evidence nor schedules cleanup. Keep physical removal
disabled in packages without independent custody.

### Scheduled expiry

`ArchivePolicy::retention` is a positive duration from the confirmed
exclusive session end, not from upload, the last measurement or a Storage
move. `None` means no automatic expiry. The recorder freezes this setting
at provisioning and seals the computed UTC deadline into the immutable
plan. Overflow is a refusal, not unlimited retention. A repeated `prepare`
cannot move the deadline. Changing graph history or a later capture profile
does not reschedule an existing archive.

Under the installation writer guard, the trusted release must service
**both** [maintenance operations](../../observations/service/src/archive/publication.rs)
on startup and on maintenance ticks. Reserve a separate bounded number of
steps for each. For example, call `retry_release()` once, then `expire_due(now)`
once, even if the retry queue was empty or Storage refused that release.
Back off a failing queue independently. Stop both on lost custody or
divergent history. Supply trusted UTC, not a client or sensor timestamp.
Do not run during restore. There is no background task inside the owner library.

- `expire_due(now)` selects at most one linked archive, earliest deadline first,
  including equality at nanosecond precision. Pending and discarded plans
  never qualify. A late finalization is eligible on the next pass. The
  deadline schedules work, not an access check: the committed tombstone,
  not clock passage, stops new [reads](#authorized-session-reads).
- The [owner journal](../../observations/service/src/store/archives/expiry.rs)
  checks the indexed deadline against the plan before committing. Storage
  I/O runs outside that transaction. Confirm settlement only after all
  exact releases succeed. A failure after unlink cannot restore access.
- `retry_release()` retries one unconfirmed tombstone even while new links
  are due, after restart or after a backward clock correction. `None` from
  either operation says nothing about the other queue. Explicit expiry uses the
  same receipts. Before contacting Storage, move that obligation to the
  back of the durable retry queue. A persistent failure cannot monopolize
  retries after restart. Concurrent turns may tie; archive ID breaks ties.
  Back off on failure; never infer release from missing bytes. Storage still
  owns physical reclamation and snapshot pins. No job, drying record,
  pending measurement or graph is removed.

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

## Authorized session reads

Give a consumer only the [v1 reader](../../crates/contracts/src/observations/archives_v1.rs)
returned by [`Archives::reader`](../../observations/service/src/archive/reader.rs).
At composition bind one domain, its `ArchiveAccess` verifier, the corresponding
Host caller audience and work limits. Never accept a verifier, role, binding
revision or Storage reference from the request.

- Host must allow `ViewWorkshop`. Machines or Filament must independently
  authorize the caller for the exact recorded session, historical channel,
  interval and session-wide gap metadata. This includes any warm-up or
  pre-event time requested. A graph grant or current device assignment
  cannot establish this history. The release still needs real domain
  adapters; the tests supply controlled decisions.
- Observations matches the archive ID, complete recorded print or drying
  identity and exact binding against the owner journal before returning
  `Pending` or `Expired`. A different association is `Missing`. Only live
  references for intersecting frames are opened. Neither graph pruning nor
  moving the bytes changes the lookup. Recheck permission before each open
  and before returning data or archive errors.
- A slice is a **point-in-time copy**, not a live delivery guarantee or a
  snapshot pin. After all Storage reads, Observations checks that the same
  publication is live in a fresh owner view. Expiry visible in that view
  refuses the read even if Storage let it finish. Expiry after that view,
  including while the final permission checks run, blocks new reads but
  does not recall the copy. Permission changes detected by those checks
  still suppress the result. A handler must enforce caller access through
  delivery and must not cache the result for another request. A consumer
  requiring a live link through delivery needs a different contract.
- A single deadline covers authorization, lookup, transfers and decoding.
  Charge complete decoded frames, including headers and out-of-range rows,
  against one byte allowance. A timeout, exhausted allowance or failed
  verification returns no prefix. A bounded decoder already running at
  timeout may finish, but its result is discarded.
- Return rows in delivery order within the half-open request, plus clipped
  **session-wide** gaps. A gap is not proof that this channel was unavailable.
  An explicit outage remains a row. The port cannot retrieve a sliced file,
  move bytes, expire a link or issue a command.

## Schema 8 recovery

Schema 8 adds the deadline index and release acknowledgement to the
existing archive journal on both engines. A schema 7 live archive keeps
its original references and has no automatic deadline. Earlier versions
did not distinguish successful release from a lost reply. Replay linked
tombstones with their original release IDs after upgrade; a confirmed
retry is a no-op at Storage. Discarded selections have no linked objects
and still use the separate interrupted-write procedure.

### Schema 7 recovery

Schema 7 adds `observations.zero_signs` on both engines. SQLite can store
`-0.0` as integer zero, and numeric exports can normalize signs. Bit 0
preserves negative zero for a value, bit 1 for a target. The original
columns still hold the readings. A retry with the opposite recorded sign
is a conflict. A legacy row with no sign evidence and a zero can serve
graphs and replay but cannot safely be sealed as lossless. Omit those rows,
mark the interval from the first to the last affected instant on that
channel interrupted, and keep the other provable observations.
If none remain, there is no archive to publish. Existing published chunks
are unchanged.

### Forward recovery and rollback

**Do not roll back just the executable.** On both engines, opening the
Observations store migrates it, even with capture disabled. Once migration
6 commits, the schema 5 owner rejects the extra table even if it is empty.
The schema 6 migration set refuses an applied migration 7, and the
schema 7 migration set refuses an applied migration 8.
An interrupted admission before commit rolls back the transaction; a
failure in another component after commit does not.

1. Before upgrade, drain writers and verify a coordinated, compatible
   [recovery point](snapshots-v1.md#copy-release-and-recovery) for the
   whole release. Keep its build, all owner images, exact managed bytes,
   prerequisites and independent installation history evidence. If rollback
   is required and that point is unavailable, do not start the upgrade.
2. Prefer forward recovery. Keep writers, replay, publication, transfer
   and reclamation fenced. Preserve the failed installation unchanged.
   Use a schema-8-compatible build, check migrations and independent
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
uses the first five migrations, checks rejection of later schemas by that
migration set, restores a separate pre-upgrade image, then reopens the
newer store and verifies its post-upgrade references. It also upgrades
populated schema 7 journals and verifies that only unconfirmed tombstones
are retried. It does not simulate a full installation rollback or
authorize a release cutover.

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
cargo test --locked -p prism3d-observations --test capture sessions::
cargo test --locked -p prism3d-observations --test snapshots
MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test installation_snapshots
MACHINES_TEST_ENGINE=postgres cargo test --locked -p prism3d --test installation_snapshots
```

The mixed-engine [snapshot tests](../../crates/prism3d/tests/installation_snapshots.rs)
stage, verify and publish a real chunk through Storage. They compare
its pinned bytes and reopened observations after a live-reference release
and read through the same authorized archive ID after graph pruning and
again after tier transfer and source retirement. The interrupted-stage test uses the selected engine
for both the Observations and Storage databases and a local object root.
The mixed Workshop tests use the opposite engine to Machines for these
two owners. The owner tests also interrupt verification, publication
and release, reopen a two-frame session after restart and compare its gaps
and live object IDs in a restored image after the original link expired.
These are disposable software tests, not installed release activation.

### Populated Workshop recovery scenario

Run both `installation_snapshots` commands above with the filter
`observations::boundaries::` for the [archive cases](../../crates/prism3d/tests/installation_snapshots/observations/boundaries.rs)
from [#1101](https://github.com/prism3d-app/prism3d/issues/1101). The
coordinator collects seven real owner images. The fixture supplies deployment
authority, device evidence, temporary local roots and the session decision.

- Limit the primary location to its existing charges after staging the first
  of two drying frames. The next reservation fails. Even when the first
  object has been published, a cut before resumed finalization contains only
  the already linked print. A cut before expiry includes both drying frames
  exactly once. Compare the stored plan, interrupted interval and linked
  object IDs in each copied Observations image, not the current database.
- Pin a print before clearing its graph and again before moving its live
  bytes. Release the second snapshot and verify both live and pinned reads.
  Pin the destination before live expiry. Reopen the registry and rebind
  the coordinator, verify the original and destination pins independently,
  then release them separately. An expired live link is not authority to
  reclaim a pinned copy.

For [#478](https://github.com/prism3d-app/prism3d/issues/478), repeat these
checks with the packaged owner roster, deployment witness and durable
volumes. Verify copied images and bytes after a process restart and an
isolated restore. A registry reopen in the software fixture does not prove
installed restart, independent deployment evidence or restore safety.
