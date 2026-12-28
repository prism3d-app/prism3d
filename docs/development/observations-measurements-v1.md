# Observations measurement scope and recovery

This is the versioned in-process boundary from [ADR 0013](../adr/0013-sampled-readings.md), part of [#535](https://github.com/prism3d-app/prism3d/issues/535). It defines no SQL, REST routes, capture policy, archive format, notice transport, equipment command, or provider discovery. The [#612 software measurements](observations-benchmark.md#software-only-acceptance) support starting with indexed samples.

## Owner implementation

Run `cargo test --locked -p prism3d-observations` to exercise the
[owner library](../../observations/service/src/lib.rs) on temporary SQLite
files and disposable PostgreSQL. No package starts it yet. Machines and
Filament remain the only installed writers of their respective readings.

- A trusted release opens one owner per installation with independently
  verified installation and timeline IDs. A mismatch on reopen is a refusal,
  not permission to adopt another history. Matching IDs **cannot** detect a
  rollback on their own. On first start, the schema and verified identity
  commit together. Restart never fills in a missing identity on an established
  store. Package activation requires the
  [deployment witness and writer fence](snapshots-v1.md#release-custody-and-deferred-cleanup).
- A running owner checks the installation and timeline in the same transaction
  as each registration, measurement or replay operation. If that row disappears
  or changes, replay refuses with `DifferentHistory` even at an unchanged
  tail. Other reads and writes return `Unavailable`. A database error is not
  proof of divergence. Stop and reconcile against deployment evidence rather
  than trying a new cursor or adopting the restored IDs.
- Keep the owner handle at composition. Give a producer only its writer and
  matching grant; give a domain its registered reader and issuer. Change the
  active generation through `activate` before admitting a replacement. The
  database retains retired generations so they cannot be reused. If the
  activation response is lost, the release can compare `active_generation`
  with the intended generation before issuing grants. A read failure is
  not an unregistered source. This check does not replace the write fence.
- The indexed journal stores each input once. UTC seconds and fractional
  nanoseconds are ordered as a pair on both engines so retry checks do not
  lose precision in a PostgreSQL timestamp. The capability determines the
  unit. Schema 7 records [zero signs](observations-archive-chunks.md#schema-7-recovery)
  before database conversion. Each accepted input advances a transactional series counter; a retry
  rolls back the provisional position. Only committed inputs send hints to
  the release router. A lagged receiver must catch up from its own cursor.
- Graph reads use the indexed samples in one snapshot. An earlier outage
  can extend into the requested interval only if its marker was within the
  grant. The owner reads one predecessor and at most 16,384 in-range
  inputs plus one overflow sentinel. A week at the Machines cadence of
  one reading per minute needs 10,080 inputs per series. More than
  16,384 inputs returns `PointBudget`, never a prefix summary.
  Request a shorter interval. The response budget is the smaller of the
  caller's limit and 4,096 points and gaps combined. Replay pages still
  return up to 4,096 unreduced inputs. These are work and allocation
  guards, not retention defaults.
- The [durable recorder](observations-capture-v1.md#durable-selection)
  selects purposes before admission. Schema 4 preserves older receipts as
  visible to both graph and replay, without adding them to archives. New
  graph queries ignore detector-only and archive-only rows, including when
  looking up the outage predecessor. Replay filters to detector inputs
  before computing positions. Coverage changes are read in the same snapshot
  and bounded separately to 16,384 transitions per graph query.
- Replay counts the binding-visible prefix and reads the corresponding page
  from one database snapshot. Expired evidence is retained for retry checks.
  Before treating an absent ID as new, the writer checks that the receipt
  count and highest position match the previous tail under the write lock.
  A hole prevents new admissions but does not invalidate a known duplicate.
  This baseline scans the series for new IDs and replay. Measure and bound
  that cost before cutover. Ordinary graph expiry never erases a receipt.
  The printer adapter has a separate retirement path for closed retry
  domains. Neither path writes managed session archives.

## Submission

Machines and registered measurement providers keep their connections. The release supplies a distinct `ProducerGrant` for each assigned series, with its verifier kept by Observations. Verify the registration and exact source, generation, device, capability and channel before disclosing source state or inspecting deduplication. Only accept writes while that source generation is current; if replacement wins before commit, refuse the old producer. An independent source lookup followed by a write leaves a race. The owner must prove a fence that orders replacement with acceptance or fail closed. No broader provider registry or cross-store transaction is established here. A source generation is not a binding revision, restore timeline, or necessarily a Host credential revision.

The producer supplies normalized observation time and a stable ID per series. Capability fixes the unit: Celsius, relative humidity or fan percent on a 0–100 scale, watts, or kWh. A numeric reading is finite, marked measured or estimated, and can carry a separate target in the same unit. `Unavailable` carries neither value nor target. Actual zero watts is an available reading. A missing measurement is not a submission, and a switch is not a measurement capability.

`Committed` acknowledges durable acceptance, not delivery to a consumer or retention for every capture purpose. An identical retry under the same series and ID returns `Duplicate` without a new replay position or a disclosure of the retained sample. Different evidence under that ID is `Conflict`, not an update. A delayed *different* observation gets its own ID and position even when its event time is older. Duplicate detection and committed position must agree on the same accepted input. To claim an ID is new, the owner must be able to exclude a previous acceptance, including after history pruning or restore. A retained receipt or a fenced producer retry domain may suffice; a missing graph row does not. If that cannot be proved, return `IdentityUnverifiable` instead of admitting a second copy. The deduplication horizon and the producer protocol that enforces it are not selected here.

### Printer inputs

Machines [normalizes fresh readings](../../apps/printers/service/src/printers/history/channels.rs)
before projecting to the existing graph keys. The protocol adapter identifies
each extruder and fan by its device-side key, not list order, display label or
permission to control it. These local channel IDs are not serialized into
card details. A channel is not a complete series: the release must still bind
the source, generation and device. Do not turn a saved card back into input.

The legacy graph cannot distinguish two simultaneous readings for the same
browser key. Omit an ambiguous key rather than arbitrarily picking one, and
keep unrelated channels. A heater target of zero is different from an absent
target. The active nozzle is a fallback only when there are no individual
toolheads. An unanswered poll cannot establish idle or end a print.

The existing device panel's print window uses the same native ID comparison as the Machines
job journal, falling back to the name when an ID is missing. A saved open
job can extend that window only for the current connection revision. Neither
the graph nor its capture phase qualifies a recorded print or a device command.

The [Machines history handler](../../apps/printers/service/src/printers/http/graphs.rs)
records the watching session's revision before reading. Before returning the
graph, it checks the saved revision, current workshop access and the watching
session again under that printer's history fence. A changed binding or lost session
returns 404; a changed caller or revoked access returns 401. Responses must
not be cached across sign-out or printer replacement. A grant alone does
not replace these checks.

### A selected print's graph

Use the pair of IDs and channel from the [print selection](machines-print-archives.md#select-a-print-for-readings).
`GET /api/printers/{id}/prints/{job}/graph?capability=temperature&channel={uuid}`
also accepts `fan_speed`. Optional `from` and `to` are RFC 3339 timestamps,
inclusive and exclusive respectively. Without them the interval is the
committed opening through the exclusive end, or through `as_of` if still
open. An unqualified job is readable only while open. A close during the
read invalidates the selection: refetch that job, not a new current job.

The [handler](../../apps/printers/service/src/printers/http/graphs/print.rs)
issues a grant no earlier than the job opening, so a zoom can inherit an
outage inside the print but never an earlier reading. It rechecks the same
Host viewer, watching session, committed interval and exact channel under
the printer fence after the owner answers. A lost selection returns 404.
An invalid interval returns 422 (`print_interval`). If the range cannot fit
360 points and gaps combined, request a shorter interval (422 `point_budget`).
An unavailable owner returns 503, never a legacy graph or archive fallback.

The private response identifies `printer_id`, `job_id`, `channel`, `capability`,
`unit` (`celsius` or `percent`), `from`, `to` and `as_of`. Times retain
subsecond precision. Use the same ordered `points` and `gaps` for chart and table:

- A sample has `at`, `quality` (`measured`, `estimated` or `unavailable`)
  and, for numeric readings, `value` and nullable `target`. `latest` is the last
  exact in-range observation, even if unavailable. Its `age_seconds` is relative
  to `as_of`, **not** job completion. Both are null without an observation.
- A mean has exact support `[from,to)`, `last_target` and measured `stats`
  (`count`, `min`, `max`, `mean`). Its `resolution_seconds` gives the width
  of a single complete age bucket or null for display reduction. Top-level
  `resolution_seconds` is the coarsest age grouping used at read time.
  Top-level `stats` uses all covered measurements before display reduction
  and is null without measurements. A cut bucket uses only finer in-range
  evidence; never reuse the statistics of the whole bucket.
- Break the line at `break_before: true`, at unavailable markers and across
  all `gaps` (`from`, `to`, `reason`). A long silence can break a line without
  proving an outage. Do not insert a zero or infer a target from a neighbor.

Run `cargo test --locked -p prism3d --test history -- observations::print_graphs`
with `MACHINES_TEST_ENGINE=sqlite` and `MACHINES_TEST_ENGINE=postgres`.

### Selecting the printer history owner

The [printer port](../../crates/contracts/src/observations/printer_v1.rs)
is an in-process contract, not an environment flag. At composition:

1. Create a Machines issuer and verifier with `bind_reader(ResourceOwner::Machines)`.
   Bind the verifier to the one owner's `printer_history` with Host identity,
   a hard pre-event capacity and a fallback graph policy. A new recorder
   starts with capture off. Configure [per-series schedules and bounds](capture-settings-api.md#graph-history-and-pre-event-bounds)
   on this recorder through the authorized Settings path.
2. Supply the issuer and that port to `Sessions::with_history` **before**
   initializing Machines. The session maintains the current print window
   regardless of capture. Only the selected owner samples, reads and prunes.
   A failed configured port is not permission to use local `readings`.
3. Machines persists channel keys and binding intervals, not a second copy of
   the observations. A new connection revision uses a new source generation.
   Exact per-channel scopes come from saved state, never from a browser ID
   alone. Resolve the key again before returning the response. A display
   rename cannot rewrite the series or change its effective start.
4. Only the Observations configuration queues polls. The installed legacy
   path still awaits each eligible write before saving live status.
   A bound session updates its print window immediately and
   [hands off graph inputs](../../apps/printers/service/src/printers/session/observation.rs)
   to one ordered worker per session.
   Up to eight polls can wait behind the one in flight. If full, log and
   drop the newest whole poll rather than wait or invent an outage. The
   worker checks the registered task and exact saved binding under that
   printer's history fence, keeping it through the last commit. Replacement
   and removal take the same fence **before** the fleet configuration lock
   and hold it through the session change. Retirement discards queued polls,
   not an admitted commit. Neither controls nor live recording take this fence.
5. An explicit outage applies to known channels. A missing channel is
   not an outage. An unanswered poll preserves the previous phase; on cold
   start without any phase evidence the recorder waits for a known phase.
   No SQL transaction spans owners. A retired mapping remains durable until
   Observations acknowledges retirement. Reconcile after edits, on startup
   and periodically, even if no printers remain.

For an Observations-backed graph, `stats.now` is the last measured value
in range, not a display average. `resolution_seconds` reports the coarsest
age tier used before display reduction; `null` means no age grouping.
`gaps` lists uncovered spans by `from`, `to` and reason (`outage`,
`not_captured`, `unknown` or `expired`). Existing panels still receive
line breaks as null points. `sampled` carries printer IDs after commit,
not series IDs or readings. A slow subscriber must still have the same
workshop admission immediately before that event. A reset invalidates all
open graphs. A new or changed browser-key mapping also triggers a refetch,
even with capture disabled or if the measurement write fails.

Run `MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test history --test printer_events`
and repeat with `MACHINES_TEST_ENGINE=postgres`. The integrated tests use
real owners and loopback printers. [#478](https://github.com/prism3d-app/prism3d/issues/478)
owns activation and legacy removal in installed products, not implementation
acceptance for [#615](https://github.com/prism3d-app/prism3d/issues/615).

## Authorized history

Machines' [current sampled graph](../../apps/printers/service/src/printers/history.rs) takes a printer and display key, keeps targets where reported, and computes [stats before display reduction](../../apps/printers/service/src/printers/history_shape.rs). The Machines HTTP adapter keeps its route, keys and job-derived ranges. The Graph v1 read instead uses one precise resource and binding: series plus domain binding revision and the permitted observation interval `[from, until)`. `until = None` is open-ended, not access to an earlier interval. Series are recorded once; a second resource can be granted a different interval on the same series.

Only the registered Machines or Filament owner issues its `HistoryGrant`. It derives scope from its saved binding and current resource policy, including Host-admitted identity and current permission for a human request. A raw ID, role, cursor, timestamp or user-supplied interval cannot mint a proof. Distinct registration tokens reject self-created pairs, and a `History` grant cannot replay detector inputs. An issuer cannot grant another owner's resource. The domain owner may explicitly authorize a historical binding, but never infer predecessor access from a current binding. Reuse of the same meter or channel, even for the same resource, does not authorize the earlier interval.

Issuance checks provenance; it is not a revocation protocol. A trusted resource adapter must order its authorization and binding against release of the result: for example, hold a bounded read fence against replacement/revocation, or revalidate the exact revision and permission before returning any answer and discard it if stale. Do not cache proofs or switch scope in flight. Observations first verifies the issuer and purpose, and answers only for the proved scope. An overly broad range is refused, not silently clipped. The adapters still need to prove this ordering and current admission before cutover; v1 does not export mutable policy or delegate human impersonation.

`latest` returns the newest retained observation by observation time, with a stable owner tie-break for equal times; `as_of` gives the read time for age, not a freshness guarantee. Choose freshness policy in the consumer. Healthy `None` means no retained observation within scope, not that the device is off or has never produced data. An outage is a typed observation; a failed configured port is `Unavailable`. `Absent` is resolved at composition for an omitted optional integration, not a substitute for faults, missing readings or a missing required port.

`range` returns bounded, time-ordered display points, coverage gaps and a summary from valid covered samples before display reduction. Use measured samples for the summary; estimates are marked rather than promoted to measured evidence. No valid covered samples means no summary. Exact aggregates wholly supported inside the request and grant are permissible; a coarser bucket straddling a boundary, outage or unknown coverage cannot supply even a count, target or extrema. Read finer evidence if available or report that span as a gap. Return `PointBudget` when the caller's budget cannot represent the range faithfully; do not hide an outage to satisfy a budget. This describes evidence, not how to store or compute buckets.

### Display reduction

Without age grouping, if the samples and gaps fit, every point is a `Sample`. Otherwise the
owner keeps the gaps, outage markers and estimates, including all samples
tied at an instant with a marker or estimate. This preserves acceptance
order even for an outage and recovery at the same instant. A repeated
outage stays open until the next available sample (including an estimate)
or the exclusive end. A separation of more than 150 seconds between
adjacent readings also breaks a run. This display guard follows the
Machines graph threshold; it does not prescribe a capture cadence or
turn silence into an outage or other recorded gap.

Allow at least one point per remaining uninterrupted run of measurements,
or return `PointBudget`. Distribute extra points by the number of distinct
timestamps each run can still show, so ties cannot take slots from other
runs. Group consecutive readings without splitting a timestamp. A singleton stays
exact. A `Mean` covers the first through the last contributing timestamp
(exclusive end one nanosecond later, bounded by the next input and range).
It carries the group's measured summary, its age resolution when the
group represents one complete age bucket, and the last reported target
in that group, not an average target or one carried through a gap.
A regular week with a 360-point budget gives
360 groups of 28. For uneven groups the summary still weights each measured
input once, not each display point. Use `latest` for current evidence, not
the last graph mean.

This projection changes neither stored evidence nor the existing device panel response.

### Graph expiry and retirement

Schema 3 adds a [graph boundary](../../observations/service/src/store/retention.rs)
for one resource kind and ID, binding revision and exact series. A narrower
grant on that binding observes the same boundary. A different machine, place,
revision, channel or source generation does not. The owner's trusted release
handle accepts `expire_graph` from verified retention policy or binding
retirement, not from a history grant, producer, client ID or requested range.

- `Before(t)` removes graph visibility strictly before `t`, even for a late
  input or a series with no samples yet. `Clear` permanently closes that
  binding's graph. Use a new revision and effective interval for a replacement.
  Concurrent or retried decisions can only advance the boundary.
- `latest` and `range` check retention in the same database snapshot as the
  observations, after authorization. Only the intersection of the expired
  prefix with the requested interval is returned as `Expired`. It consumes
  a gap slot. Expired inputs cannot extend an outage, count toward the query
  limit, enter statistics or appear in a display mean.
- `subscribe_expiry` provides bounded, post-commit hints to the trusted
  router only. Do not expose raw binding keys to a client. On restart, lag
  or uncertain delivery, refetch through the domain's current permission
  and binding checks. No hint is needed for a no-op.
- Owner snapshots include the boundary as of the captured image. A store
  that already ran schema 3 but lost its retention table fails admission
  rather than silently exposing the old graph.

This is logical expiry, **not disk reclamation**. The shared journal still
holds exact retries and ordered recovery evidence. Neither expiry nor clear
changes a replay cursor, dryer input or archive. Reclamation requires a
separate proof that no binding, recovery or retry obligation needs a row.
The [printer adapter](../../observations/service/src/printers.rs) advances
the binding's boundary on the poll clock, including outage polls. It checks
at most once a minute or once per retention interval if shorter. A changed
horizon gets a fresh check. For a standalone owner call `tick_expiry` on
the trusted maintenance clock, not with a caller's requested range. The
tick locks current policy before advancing the boundary. Saved settings
take precedence over the fallback supplied to the tick or tiered reader.
Use the same fallback throughout the release (raw without automatic expiry
for a standalone recorder). Graph reads resolve the schedule in the same
database snapshot as coverage, boundaries and observations. Age tiers
are calculated on read from indexed evidence after authorization, not
stored as a second time series. A live generation retains retry evidence
even when none of it is visible to the graph.

Schema 5 records every registered consumer, including before the first
sample. [Reclamation](../../observations/service/src/store/reclaim.rs)
requires an inactive generation with a complete inventory. Earlier
generations lack this proof. The release decision must match the entire
registered inventory of the same machine's temperature or fan series,
and every binding must already have expired the proposed interval. A
shared meter is not eligible.

Each committed batch removes up to 512 graph-only rows. It preserves
detector and archive inputs and advances a series-wide expired prefix
in the same transaction. Future bindings cannot mistake that prefix
for complete coverage. Replay checks the remaining count plus the
intentional deletions against the original tail; positions are never
renumbered. Repeat until zero. SQL row removal can make pages reusable;
it does not necessarily shrink a file or refund any managed storage.

Run `cargo test --locked -p prism3d-observations --test measurements --test snapshots`
for both engines, including reopens, an expired prefix before a dense week,
concurrent changes and restored copies.

## Ordered recovery

`ReplayReader::as_of` is a point lookup for an independently gated rule.
It needs a `Recovery` grant and a binding-visible checkpoint. In one verified
snapshot, check the same journal, coverage, history and replay floor as
`catch_up`. Return the scoped tail and at most one detector input, in
descending observation time then commit order, at or before the requested
instant. The checkpoint verifies continuity; it is **not** a lower bound on
the selected sample. Reject an expired winner even if the caller's checkpoint
is still valid. Keep estimates and outages in the ordering. `covered_from`
bounds what the held registration can prove: a retained predecessor before
that instant is not eligible. Never use graph
selection, graph retention or an aggregate to answer this read.

The [current Filament worker](../../apps/filament/service/src/automatic/worker.rs) drains dryer inputs and commits detector state with resulting sessions and spool participation. The [detector](../../apps/filament/service/src/automatic/detector.rs) needs sustained fresh power, interrupts on a missing watt reading, and only uses energy when the optional meter/counter evidence supports it. The [Filament baseline](../../apps/filament/service/migrations/postgres/0001_filament.sql) preserves a power outage and pairs optional energy from the same snapshot window.

`catch_up` reads immutable, unreduced observations for one exact authorized binding. A global position with late filtering would disclose predecessor activity via positions, floors or empty-page progress. Event-time ordering or a raw database sequence can miss a late commit. V1 instead requires a logical, contiguous, binding-visible commit order, with the rows, floor and tail from one owner snapshot. A committed observation may be visible in several authorized scopes without requiring duplicate stored readings. A backend might compute the scoped order from a retained source journal or keep an index that maintains scoped checkpoints; either must preserve earlier positions as late inputs arrive and report expiry honestly. If an adapter cannot establish scoped order and coverage (including for an interval narrowed after pruning), it must refuse or report the gap, never expose a shared-series checkpoint or claim an invented empty origin.

The cursor binds the version, exact resource, series and interval (including binding revision), installation history, restore timeline and last delivered position. `None` starts at position zero, not the retention floor. The page must be a contiguous prefix after the cursor, may be shorter than requested, and advances only through delivered inputs. Position reuse, duplicate IDs in a page, unknown input version, an empty page before the tail, and a checkpoint ahead of the tail all fail rather than skipping. Across pages the owner prevents multiple positions for one observation; the consumer still deduplicates redelivery using the stable series and observation ID. A prior cursor on a different scope is refused even when the old and new positions match. A checkpoint older than the retained prefix expires; an outage input can be replayed, while a break in required capture coverage is a `Gap`, not an invented outage or a caught-up page.

On divergent restore, use evidence outside the restored history to rotate the timeline before accepting writes or replaying; a cursor at an equal tail is still from different history. An ordinary restart does not rotate it. An unresolved restore or coverage error cannot advance the cursor or silently restart it at the floor. Subscribe to [backend wake-ups](module-contracts.md#backend-wake-ups) before catching up. Notices may be lost or coalesced; reconcile from the durable cursor on start, after lag, and periodically. A notice carries no authority or detector evidence.

Filament owns detector progress, deduplication, the durable cursor and resulting session/spool records, committed together. Distinguish a retry from a delayed old-time input: if Filament cannot apply a committed input safely, stop before it or record the ambiguity in durable review before advancing. Never infer standby or continuity from elapsed time, a missing sample or a reconnect. This single-series port does not promise an atomic snapshot or relative replay order across power and energy channels. Use the owner's separate [dryer inputs v1](observations-dryer-inputs-v1.md) ports for paired evidence; independent latest reads cannot reconstruct it. Keep today's capture running until the publisher and consuming owner can prove correlation and coverage with real adapters. No command is authorized by a history grant or replay.

The `prism3d-contracts` tests pin the external v1 types/ports, scoped grants and pure retry and replay checks. They are not evidence for a provider registry, source or permission races, actual history calculation, cross-channel correlation, owner commit ordering, a deduplication horizon or restore detection. Those need disposable owner integration tests before wiring callers.
