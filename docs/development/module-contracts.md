# In-process module contracts

[`prism3d-contracts`](../../crates/contracts) publishes versioned in-process interfaces for the [#535](https://github.com/prism3d-app/prism3d/issues/535) [boundary inventory](module-boundary-inventory.md). This page indexes the contracts and their guarantees. These interfaces and fixtures do not install adapters, move existing callers, or split databases.

## Version and authority

- The Rust version module names the contract version, not the Cargo package version. Treat a published version as immutable: changing a public Rust type, field, variant, signature or meaning requires a new version. Adding a required field or an enum variant can break Rust callers even when a similar HTTP change would be compatible. Add a separate operation/interface without changing existing clients. Pin public shapes in external-client tests and pin the semantics with behavior tests. Filament's [public HTTP v1](../adr/0021-public-filament-api.md) retains its separate compatibility rules. The browser SSE, private routes and private staging socket are not module contracts.
- The public REST surfaces are [Filament HTTP v1](../../apps/filament/service/api/v1.yaml) and its external [Spoolman v1 compatibility view](../../apps/filament/service/api/spoolman/spoolman.yaml). Their hand-written, versioned OpenAPI documents are the source of truth, with spec lint/example validation, real provider conformance, and same-version compatibility checks. Screen-private routes, in-process Rust, private staging, and operational probes do not get public OpenAPI documents.
- Only the release entry point wires owners together. It gives each registered caller only its permitted interface and proof. A job ID, profile ID, claimed role, series ID, object ID, digest, cursor or caller-supplied header is not proof. For a background operation, the receiving owner verifies the release-wired scoped grant. For action on behalf of a person, also verify host-authenticated admission and current permission; the owner checks its own resource policy (e.g. Projects membership). Use an opaque verified context, not copied role fields or the workshop's session cookie. A normal in-process type boundary prevents accidental coupling, not hostile code in the executable.
- Resolve `absent` from release composition. Do not initialize, subscribe to or attempt to backfill an omitted optional owner; fail registration for a missing required one. A configured owner that fails, times out or cannot verify a precondition is `unavailable`, not `absent` or an empty result. Do not use that failure to drop holds, ignore a safety check or grant broader access.
- The four [release compositions](../adr/0006-helm-and-compose.md#product-and-distribution-are-separate-choices) include Host, Storage and Observations once each. Printers registers Machines; Filament and Projects register their respective owner in each standalone release. The Slicer owner joins both releases that include Projects when [#1128](https://github.com/prism3d-app/prism3d/issues/1128) builds it; CAD has no owner. Production is bundle-only, requires Machines and Projects, and can work without Filament matching. Settings owns no database. The target includes the [Automations owner](../adr/0010-running-services.md#user-defined-automations) in the bundle, standalone Printers and standalone Filament, not standalone Projects.

## Slicer v2

[`slicer_v2`](../../crates/contracts/src/slicer_v2.rs) carries one verified
plate stream and the selected engine's own settings, progress, messages,
estimates and bounded output stream. See [background server slices](slicer-jobs.md) for
execution, cancellation, authority and the private job API.

## Host identity v1

[`identity_v1`](../../crates/contracts/src/host/identity_v1.rs) separates admission from an action check. The inputs come from the existing [session admission](../../crates/identity/src/sign_in/session.rs), [workshop action checks](../../crates/identity/src/sign_in/permissions.rs), [Filament access](../../apps/filament/service/src/access.rs), [Projects profile extraction](../../apps/projects/service/src/lib.rs) and [Production queue authorization](production-queue.md). Host remains the only writer of profiles and workshop grants.

- **Provenance.** At composition, make a distinct `CallerIssuer` / `CallerAudience` pair for each registered consumer. Only trusted Host ingress gets the issuer. After applying the existing local session or verified Supervisor ingress rules, it issues an opaque `Caller` containing evidence the Host adapter can recheck. Only the Host adapter for the bound audience gets the opener. Host mediates any transfer to a second audience; a module must not hand off an admitted `ProfileId`, a `Caller` for the wrong audience, or a cached decision as proof. The context lasts only for the originating request, never across jobs, processes, snapshots or replay. Client-supplied headers cannot mint it.
- **Admission.** A successful human check identifies a stable local `ProfileId`. Monitoring inventory, browsing Projects and reading personal settings all require a verified profile. Managing Filament clients requires a current Admin. Admission does not grant a write. [Machine credentials](../adr/0021-public-filament-api.md#independent-machine-credentials) and Spoolman addresses are independent of this caller context.
- **Workshop actions.** `authorize(caller, action)` checks the current credential, expiry, grant version and relevant resource scope. It does not return a role to reinterpret downstream. A User's allowed machines bound assignment and control. An observed job is not proof of ownership. Host checks workshop authority, not resource ownership, bed review or machine readiness. The receiving module gets those facts from their owners; it must not trust a submitted `owner`, `submitter`, or claimed idle state.
- **Refusal.** No valid admission (including revoked or expired proof, foreign audience or missing profile) is `NotAdmitted`; insufficient current authority is `Forbidden`; an unverifiable Host or ingress decision is `Unavailable`. None grants read access. A current check does not serialize a grant across a separate write or a wire send; the current write/start locks stay in place. Their cross-owner replacements are not defined by this identity read.

## Host automation access v1

[`automation_access_v1`](../../crates/contracts/src/host/automation_access_v1.rs)
separates interactive Admin holds from scoped background runs. A release
registers a distinct caller audience and grant pair for Automations.
The saved profile and rule-scoped grant revision are lookup inputs, never a
credential or a delegation of interactive Admin authority. Verify the exact
enabler on each run and retain the hold through the attempt. Resource,
capture and destination checks remain independent. See
[background authorization](automations-v1.md#background-authorization).

## Host source configuration v1

[`configuration_v1`](../../crates/contracts/src/host/configuration_v1.rs) defines a typed interface for reading the source and holding its version through a binding save. [The Host adapter](../../host/service/src/source_configuration.rs) supplies this read for Filament's non-admin binding list and the Machines power-binding precheck. Until the stores separate, [Filament's write](../../apps/filament/service/src/place_climate/store.rs) still locks the source in the shared transaction and the [Machines write](../../apps/printers/service/src/home_assistant/power/mod.rs) retains the provider address and foreign key checks. Neither write yet uses an independent `hold_source` guard. There is no generic settings lookup, secret, URL, environment map, mutation or device command. Host owns the shared source configuration; the consumer still commits its own bindings.

- **Read.** `current_source(grant)` returns the configured `SourceId` and `SourceRevision`, or `Ok(None)` for a healthy Host with no source configured. The release creates a distinct binding for each permitted Machines or Filament consumer; the Host verifies its grant before reading or revealing state. An unregistered caller gets `Forbidden`, and failure to establish state gets `Unavailable`. The address/connection credential remains with the Host/provider. Same-address credential rotation preserves source identity but changes revision; an address switch (including a switch back) gets a new identity. The revision is an equality token, not an ordered cursor. After a divergent restore do not revalidate a stale discovered version: fence restore and issue a fresh revision before serving conditional writes.
- **Conditional local binding commit.** Match the device discovery result to its exact source version; a notice or independent second read cannot make a check-and-write atomic. `hold_source(grant, expected)` returns `Changed` if the checked source was replaced, revised or removed; `Unavailable` if the Host cannot establish a fence. It returns an owned `SourceHold` only after acquiring the fence and checking both IDs under it. Every Host source mutation must use the same fence. Acquire it after outside discovery, hold it only through the short bounded consumer-local validation/commit, and release on rollback, cancellation or commit. A timeout does not authorize a save. This is not a cross-store transaction or a human permission: keep Admin checks, consumer binding revision and resource constraints. The [reverse binding contract](#host-consumer-configuration-v1) uses the same ordering. Runtime fencing and locking-order tests are required before cutover. [ADR 0011](../adr/0011-settings.md#home-assistant-connection-and-device-bindings) and #566/#589/#591 cover the owner/provider implementation.

## Host notification delivery v1

[`host::notifications_v1`](../../crates/contracts/src/host/notifications_v1.rs)
is the text delivery port for [ADR 0011](../adr/0011-settings.md#notification-delivery).
The release makes one `bind` pair per installed caller, gives `Access` to
[Host](../../host/service/src/notifications.rs) and only the corresponding
`Grant` and port to the caller. The [Storage worker](#storage-warnings-v1)
uses a separate registration from Machines.
Machines must authorize and render its own text (1–4096 UTF-8 bytes, no NUL
or blank message). Storage has only two fixed messages; neither accepts
private content. Sample through [Storage warnings](#storage-warnings-v1).
Do not grant either capability to a rule. Rule authority and photo delivery
need separate, scoped interfaces.

The owner's action ID is stable across attempts and restarts. Reconcile a
lost response with `receipt` using the **original** destination revision.
The unique key is caller, action and destination ID, not revision. A changed
revision cannot redirect a pending message or bypass deduplication. Host
commits `Uncertain` before external I/O; only the insert winner may send.
The commit orders dispatch against edits. No Host writer waits on a provider.
Home Assistant also rechecks the source and destination after authentication.
Disabling cannot recall a dispatched message. `Delivered` means provider
acceptance, not that someone saw it. `Failed` is known non-delivery. No
outcome automatically retries. Cancellation or a missing acknowledgement
can leave `Uncertain` indefinitely. Run outside control, admission and
snapshot paths; never keep an owner transaction open for delivery.

Host allows **36,864** receipt identities across all callers. Machines and
Storage retain **16,384** slots each. Automations has **4,096** separate
slots. All historical identities count, including older, uneven allocations.
A new claim at either limit returns `LedgerFull` before any provider I/O.
Exact receipts remain readable and replay cannot consume a second slot.
Never delete uncertain or completed evidence to resume sending. Before enabling
high-volume producers, establish a retirement boundary with each owner
that excludes replay across restarts and restores; v1 has no such proof.

The private Admin API at `/api/settings/notifications` lists named destinations
and the current shared Home Assistant revision (`GET`). `PUT` accepts one
`action`: `add` with `name`, `enabled` and `target`, `enable` with `id`,
`revision` and `enabled`, or `remove` with `id` and `revision`. Refresh
after a change or conflict. Add a new target rather than transferring
authority to a different address. No HTTP route sends notifications.

- `provider: ntfy` requires a single `topic`, optional `token` and HTTPS
  `server` origin (default `https://ntfy.sh`). Host seals all three with
  the deployment settings key. Use only trusted servers and enforce network
  egress policy at deployment; HTTPS alone does not restrict reachable hosts.
- `provider: home_assistant` requires the observed `source_revision`. Only
  `notify.<service>` or the default `persistent_notification.create` can be
  selected with `service`. A changed source revision requires a new selection.
  No new URL, token or Supervisor credential is stored.

### Automations notifications and receipts

The release binds a [separate Host operation](../../host/service/src/notifications/automation.rs)
to the local [automation-access audience](#host-automation-access-v1). It
does not add a caller, content variant or attachment operation to the
published v1 text interface. The operation consumes one stable action ID and
typed evidence from the exact authorized rule revision. Host owns the fixed
text, destination configuration and provider transport. The original rule,
grant, configuration, input and deployment fences remain in force through
dispatch and settlement. The durable Host claim excludes duplicate wire
dispatch without holding a database writer during provider I/O.

Automations has its own scope in the same receipt ledger. The read-only
lookup is not a delivery grant. It requires independently witnessed Host
lineage and the original action and destination revision even after an edit
or removal. An absent or uncertain receipt never establishes non-delivery
or permits replay. See [Automations recovery](automations-v1.md#checking-uncertain-actions).

## Host notification attachments v1

[`host::notification_attachments_v1`](../../crates/contracts/src/host/notification_attachments_v1.rs)
adds a separate in-process operation for Machines without changing
[`notifications_v1`](#host-notification-delivery-v1). Host checks the same
release registration and rejects non-Machines grants. Do not wire this port to
Storage, Automations or HTTP. Machines owns authorization to use the original
still and the recipient's opt-in for the selected destination revision. This
contract does not select events, store preferences, acquire stills or start
a sender. `photo_destinations` lists exact enabled hosted revisions for the
Machines Admin editor and save validation; it does not contact providers. The
[producer](README.md#printer-job-alerts) calls delivery from background work,
with no machine session or owner writer held.

**Before opt-in:** Anyone with the provider-generated file link can fetch the
photo while ntfy retains it, even if they cannot read the topic. Don't opt in
for photos that need access controls. Machines shows this warning before
allowing opt-in. ntfy controls expiry (its published default is three hours;
tier limits can differ); Prism3D cannot promise a retention period, revoke a
forwarded link or recall a downloaded copy. No Prism3D or camera URL is created,
and no caller can send a remote-fetch URL, service name or credentials.

- Uploads are supported only at the exact hosted `https://ntfy.sh` origin
  (including the default configuration). Self-hosted ntfy remains text-only:
  enabled upload storage, per-file limits and finite expiry are not verifiable
  from the saved origin. Supporting it requires a product decision on how to
  establish these properties, not an exploratory publish.
- [Native ntfy upload](https://docs.ntfy.sh/publish/#attach-local-file) uses a
  single `PUT` to the saved topic, with the JPEG as its body, a fixed anonymous
  `X-Filename`, and RFC 2047 UTF-8 `X-Message`. Host accepts 8-bit grayscale or
  RGB JPEGs up to 1920 pixels on either edge, and caps input and upload at
  2 MiB, matching the published [ntfy.sh free tier](https://ntfy.sh/v1/tiers)
  per-file limit, not a universal ntfy limit. Host decodes and re-encodes pixels
  to omit the source metadata. The message still follows the v1 text bound. If
  ntfy's header rules would change the text, Host uses JSON text instead.
- Photos off, absent, invalid, oversized or unsupported use the existing text
  request, selected before provider I/O. All Home Assistant service types stay
  text-only. [Companion attachments](https://companion.home-assistant.io/docs/notifications/notification-attachments/)
  require retrievable media; authenticated media hosting is out of scope.
  Provider quotas, outages and policy may still reject an otherwise eligible
  upload. Once a request is attempted Host does not send again, even as text.

Both operations use the **same** caller/action/destination claim and
`notifications_v1::receipt` at the original revision. Host stores no photo
bytes or provider file link in the ledger. Changing representations or the
selected revision does not clear a claim or create another capacity slot.

## Host device capabilities v1

[`host::devices_v1`](../../crates/contracts/src/host/devices_v1.rs) gives each
registered domain Admin discovery and conditional binding edits, visible live
readings, and a separate Machines-only outlet command. [Device identities,
fences and conformance](devices-v1.md) specify how a Host adapter publishes a
single normalized series independently of who binds it. This adds no connection,
protocol, release wiring, notification or browser API.

## Recovery rules

Read current state from its owner; bounded notices can coalesce or be lost. For facts, commit the record (or an outbox row) with the source change and publish a wake-up only after commit. Register the subscription before reading; reconcile on startup, lag and periodically. The router has no history and a notification is not evidence. Equipment commands are authorized direct calls; they are never driven by a replay.

The owner defines stable fact identities, revisions and recoverable read order. Commit order is not event time and a generated Postgres sequence alone can skip a late commit. The consumer commits its business result, deduplication state and cursor together. When it cannot apply a record, it either durably records it for review or stops before that record; it never silently acknowledges it. Equal revisions must represent equal facts. Late corrections can revise a fact, not create a second charge or print.

For Machines material/usage/recorded-print feeds and Observations detector inputs, the release and each registered reader agree an explicit [`recovery_v1`](../../crates/contracts/src/recovery_v1.rs) minimum commit age **and** minimum retained positions for that feed/scope before enabling recovery. Readers rely on that minimum, not indefinitely retained history. Both bounds must have passed before pruning a contiguous prefix; positions allocated for uncommitted writes or graph-only records do not count. Commit pruning and the floor together. This is a versioned window rule, not a deployment storage-size default. Owners must budget for the necessary burst volume and refuse to claim healthy coverage if they cannot maintain the agreed window; expose a gap rather than silently advancing it under space pressure. No hypothetical reader extends retention. Persist exact outstanding evidence (e.g. unresolved print/input associations) separately if it must outlive the replay window. Time alone is never a release decision.

Before serving writes or catch-up from a divergent restore, the owner must distinguish that history from the previous timeline. Rotate its history generation before accepting writes after a rollback, even if the restored position might later equal the old tail. Do not rotate on ordinary restart. The concrete restore detection/handoff is part of the owner implementation; a generation stored in the same restored database cannot by itself detect rollback. An ahead-of-tail, expired, wrong-source, wrong-generation or unsupported-version checkpoint is not an empty page. Reconcile from verified owner facts with explicit coverage if possible; otherwise preserve prior accounting or holds and flag the gap for review.

### Backend wake-ups

The [release router](../../host/service/src/events.rs) schedules a read, not
delivery of an event payload. Register only installed consumers. Subscribe
**before** taking the initial snapshot. Drain the owner at startup, after a
matching hint and periodically even if no hint arrives. A slow reader does
not block the writer: a watch coalesces changes, and a lagged broadcast
reader subscribes at the live edge before catching up. A disconnected
publisher is not an omitted integration. Keep reading on the periodic
schedule, reporting failed reads without discarding the checkpoint.

- In Workshop, [Filament](../../apps/filament/service/src/startup.rs) owns the
  Machines subscription for the life of the mount. Each wake reconciles both
  material and usage feeds through their existing read-only ports. A usage
  correction needs no corresponding occupancy change. Standalone Filament
  never registers this worker.
- For [measurements](observations-measurements-v1.md#ordered-recovery), keep
  `Observations::subscribe()` at the trusted release. Pair it with a dedicated
  `bind_reader` verifier in `Topics::new`. The registered resource owner issues
  a `Recovery` grant for `measurements`; a display grant cannot subscribe.
  For [paired dryer inputs](observations-dryer-inputs-v1.md#reader-authority-and-replay),
  use `subscribe_dryer()`, `bind_dryer_reader` and `dryer` instead. The latter
  matches the place and both meter assignments, not just the power channel.
  Neither subscription returns a key or reading. Registration checks grant
  provenance, not ongoing authority. Keep the subscription in the trusted
  binding owner, not in a client or rule. Cancel its pending wake and drop
  it on revocation, expiry or rebinding before notifying the consumer.
- A subscription does not replace the separate owner read grant.
  Revalidate the binding, authority and capture policy before using the
  result. Never derive authorized times, zeros or continuity from a hint.
  Graph expiry only invalidates a display, not a detector checkpoint.
  Keep commands on their direct authorized ports. A retry can repeat a
  **read**, not a start, switch or user notification.

**Scenario for [#604](https://github.com/prism3d-app/prism3d/issues/604).**
Run `cargo test --locked -p prism3d-host --test events`,
`cargo test --locked -p prism3d --test observation_events` and
`cargo test --locked -p filament-service --test owner_boundary`. After the
first reading, withhold wake-ups for an outage followed by a late zero-watt
sample. Check that the next scheduled read from position 1 yields the outage
then the late input, ending at position 3. No sort by observation time,
graph read or restart at the floor. Repeat with a lagged consumer, a corrected
usage revision, expired history and a divergent restore. Check stored balances
and cursors and require review for a gap. The [combined ingress test](../../crates/prism3d/tests/bambu/usage_feed.rs)
also checks that no equipment command went out. These are disposable owner
and contract tests, not activation of Observations in a package. [#478](https://github.com/prism3d-app/prism3d/issues/478)
repeats the scenario with installed producers and consumers.

## Machines FDM materials v1

[`materials_v1`](../../crates/contracts/src/machines/materials_v1.rs) gives the release-registered Filament background consumer a separate `FilamentMaterialsGrant` (not a usage grant, human permission, or control authority). The Machines adapter checks the binding before reading or revealing availability. Standalone Filament has no such adapter; an installed Machines owner that cannot read returns `Unavailable`. A healthy snapshot may contain zero FDM machines or a machine last seen offline.

| Operation | Source and purpose |
| --- | --- |
| `current(grant)` | Consistent view of registered FDM machines, model, name, availability, active print and holders from [Machines position reports](../../apps/printers/service/src/printers/positions.rs) and status; supports Filament [place sync](../../apps/filament/service/src/printer_places.rs) and [reported slots](../../apps/filament/service/src/reported.rs). Includes attachments, last-known detached units, and the manual external fallback where there are no attached reports. Serial, when known, follows an AMS across ports; a machine-local port/holder and a one-based slot are not globally stable unit identity. Unreported is not empty, and loaded without a tag is valid. Reported color, material, brand, product, note and percent are display/identification inputs, not assigned inventory values. `observed_at` is when the evidence changed or resumed, not read time or a promise that a cached report is fresh. The separate [conditional placement check](#machines-readiness-and-placement-v1) must be held through an explicit human save. |
| `job_summary(grant, job)` | Stable Machines job ID, original name and machine label, time, state and reported progress for [Recent prints](../../apps/filament/service/src/recent_prints.rs). `Ok(None)` means no matching retained record. Removing the machine does not delete its jobs. Progress is an optional 0–1 display fraction, never a consumption multiplier. Filament owns its local charges and client-reported prints; this read is not the managed-input association or proof the job used specific bytes. |
| `read_changes(grant, after)` | Committed occupancy and AMS drying facts, replacing latest-row scans for [moves](../../apps/filament/service/src/printer_moves.rs) and [AMS-derived drying entries](../../apps/filament/service/src/ams_drying.rs). Adjacent occupancy changes must be retained even if a notice is missed and a later report changes the same slot. Drying intervals come from [run and spot records](../../apps/printers/service/migrations/): stable run and interval IDs, observed machine/holder/slot, occupant tag when known, start, observed end or uncertainty, and optional set-point Celsius (not measured temperature). A spool swapped during a run creates a different interval. A late end or temperature correction revises that interval; it is not a second entry. An outage alone is neither an observed end nor evidence of continuity on reconnect. |

The material feed has its own `History.source`, separate from the usage feed even in the same installation. Both apply the [v1 window rules](#machines-fdm-usage-v1) (max 256 records, consecutive commit positions, exclusive checkpoint, no silent skip of an unknown version, expiry or restore). Notices can wake either read but do not carry durable evidence. The two feeds have no common cursor or relative delivery order: if usage arrives before the occupancy evidence needed to attribute it, retain it for later reconciliation without deducting from the current spool. If history is missing, preserve inventory and old deductions; a current snapshot is not historical evidence.

Filament alone applies a move, establishes inventory identity and posts ledger/drying changes. Neither detachment, missing report, color/material change nor a loaded reading without a resolving tag proves a spool move. Respect later manual moves; keep prior attribution through replay and use historical occupancy/tag evidence, or defer the unresolved interval to review. Apply a corrected revision once and commit receiver state and checkpoint together. The fixture pins page validation and redelivery, not a database's locking or a receiver's atomic commit.

## Machines FDM usage v1

**Purpose and access.** Only the registered Filament background consumer receives the [`FilamentUsageGrant`](../../crates/contracts/src/machines/usage_v1.rs). Machines gets the corresponding verifier and checks the grant before disclosing any history or its availability. A pair created elsewhere cannot authenticate against the registered verifier. The grant is process-local and limited to this read; it does not survive process exit, affect a human role or authorize a command. No host registration or database adapter is installed by this change.

**Request and record.** `UsageReader::read_changes(grant, after)` reads up to 256 committed revisions, exclusive of the durable checkpoint. `None` means the origin, not the current floor. `UsageRevision` identifies the physical machine, its locally recorded job and a logical usage fact scoped to the producing installation and feed (`History.source`). Revisions of one fact keep its identity, carry the full evidence, and use increasing nonzero revisions. Do not reuse a fact ID for another job or occupant; spool codes and ledger amounts do not appear in Machines history.

The evidence includes the holder key, observed AMS serial when reported, one-based slot (also for external holders), the occupancy observation time if known, and tag kind/value when reported. Percentages refer to the same tagged occupant on a 0–100 scale; planned grams are finite, nonnegative grams, not a measured charge. Outcome tells Filament if an estimate can be settled: use the tagged percentage drop against the original charged net weight, or the planned amount only on success when percent evidence is absent. Do not scale either by job progress. This is an FDM-specific fact, not a generic job outcome. Keep absent evidence distinct from zero.

**Window and order.** Persist the cursor's `(version, source, generation, position)` and reject an unsupported checkpoint version, even for the same source and generation. Read the replay floor, committed tail and page from a single consistent owner snapshot. Positions are consecutive within one generation. For example, serialize allocation of the contiguous position range and the tail update on a stream row locked through the same local transaction that stores the facts. A rollback must leave neither a hole nor an advanced tail. Time-ordering events or reserving positions outside that transaction are not substitutes.

The floor is the greatest pruned position, or 0 before pruning. A checkpoint at the floor can read the first retained position; an older one expires. `ChangePage` checks the entire expected page for gaps and unsupported record versions. `next()` is the last delivered position, or the submitted checkpoint on an empty page. An empty initial read (`after = None`) returns a position-zero cursor with the feed's history; the consumer may persist it before the first record arrives. `more()` only describes that read snapshot. An undecodable record version also fails the whole page. The [retention policy](#recovery-rules) applies to committed occupancy and usage; no delivery queue accumulates for an omitted Filament.

**Attribution and correction.** Filament records how the usage was mapped and what was actually deducted. Use the recorded occupancy, not the current slot. If historical evidence cannot resolve a spool, store unassigned usage for review. Duplicate and older revisions must leave the local result unchanged. Replacement and usage application must serialize in Filament's store. Filament, not Machines, owns reassignment and the decision to carry the old charge; a correction uses the original basis and previous ledger, never the replacement spool's starting weight. Moving a 40 g charge to a spool with 500 g and correcting the charge to 60 g takes only another 20 g; replay leaves 440 g. Never refund weight the ledger did not deduct. Keep source print history even if the spool is removed. On expiry or divergence, reconcile with preserved source facts and recorded assignments or surface a gap; an empty page or current slot cannot resolve an old job.

**PostgreSQL producer.** Machines commits the opening baseline with the job, then appends changes from the same job in owner commit order. The baseline references the exact retained occupancy observation verified against the accepted opening report. If the occupant hasn't changed, this is the earlier material fact's timestamp, not the job's start or poll time. A terminal revision and the job's end commit together; a restarted session can revise an already-ended job only with matching printer-native identity and binding. A same-slot replacement during a job stops percentage comparisons against the starting occupant and withdraws undivided planned grams from that occupant; retain that plan without occupancy for review. Missing evidence at opening is not filled by a terminal or current slot read. Existing pre-cutover progress remains available for display, but legacy usage rows without reliable occupancy history are not replayed as new charges.

**Evidence.** `cargo test --locked -p prism3d-contracts` checks v1 shapes, scoped
proofs, and replay behavior. The [cutover matrix](machines-filament-cutover.md)
lists the disposable PostgreSQL tests for real ingress, owner transactions and
Filament's durable accounting, including replacement and correction.

## Filament print abrasiveness v1

[ARCH-0006](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0006-filament-abrasiveness.md)
and the [Target wear view](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/diagrams/wear.md)
define the [job-scoped read](../../crates/contracts/src/filament/abrasiveness_v1.rs).
The release binds a process-local `MachinesWearGrant` to the installed
Filament owner. Filament checks the binding before querying its own database
for the exact machine and job. Results carry per-usage identities, attribution
revisions and retained evidence, with no spool IDs, tags or inventory balances.

Filament records evidence when it assigns the usage, in the same transaction
as attribution and the stock change. Automatic attribution uses the retained
occupancy and does not count a catalog link added later as historical material.
An explicit resolution of an unassigned use can establish its material.
Duplicate deliveries, subsequent usage revisions, carrying a stock charge to a
replacement spool, and catalog upgrades do not reinterpret an assigned use.
Existing records without material evidence stay unknown.

No installed owner is distinct from `Unavailable` (including an unverified
restore) and a successful response with unknown or no retained evidence.
A missing answer is not a negative. Machines does not keep its own
classification rules. Wear accounting, timing and toolhead assignment are
separate from this read. The [individual part wear reconciler](printer-parts.md)
joins retained nozzle-feed length estimates to exact usage fact identities.

## Projects protected input v1

[`protected_input_v1`](../../crates/contracts/src/projects/protected_input_v1.rs) specifies the in-process handoff for capabilities behind the private [loose G-code socket](../../apps/projects/service/src/library/artifacts/staging.rs) and [Projects' revision and plate holds](../../apps/projects/service/src/retention.rs). The current socket does not serve revisions, BGCODE or numbered packages. The packaged queue is read-only and has no execution binding. Production requires Projects; registration fails if it is missing. A configured owner that cannot answer is `Unavailable`, not absent.

**Exact original.** `resolve` selects one immutable private artifact or `(project, revision)` and a loose toolpath or an explicitly numbered, inspected package plate. The original descriptor is a stable Projects `OriginalId`, exact original SHA-256, nonzero byte length, and inspected format (`Gcode`, `Bgcode`, `Sliced3mf`). For a package the digest and size describe the entire retained original, not an extracted plate, reconstructed archive or part manifest. The selected number is part of the binding even when two plates share the same bytes. A revision selected via a saved project snapshot still resolves the exact revision; Production can record snapshot provenance but never resolves “latest” here. The legacy loose G-code workflow establishes a limit today: one unnumbered plate of 1 byte through 64 MiB. The adapter verifies inspected plate membership, applicable limits and exact storage data or returns `UnsupportedInput` / `OriginalUnverified`; shape support does not enable an unwired selection. Legacy revisions without exact originals do not substitute rebuilt bytes.

**New work versus recovery.** The release gives the registered Production caller distinct input and recovery grants and gives the Projects consumer of verified Machines associations its own grant. A grant from another registration never matches. `resolve`, `prepare`, `check`, `open_original` and `protect_execution` require the input grant and current Host caller proof for Projects' audience. For new preparation, derive the submitter from Host, require workshop submission permission, and check that this profile owns the artifact or has project write access. For execution, recheck the saved submitter's resource access and the current confirming actor's workshop authority for the exact job; use the authoritative workflow facts, not claimed ownership or a copied Admin role. An authorized coordinating Admin can act for an exact job without gaining general private file access. Check all policy before disclosing metadata, storage state or bytes. Authorization failure is `Forbidden`; the adapter must not distinguish hidden input from missing input to an unauthorized caller. Byte reads are internal to the admitted workflow; keep a reader pin until EOF, failure or drop, check the full original against the descriptor, and never treat an incomplete read as dispatch input.

**Obligations and retries.** Projects is the only writer of holds. Production journals the intended exact `(submitter, selection, original, Projects history, request ID, execution ID if applicable)` before asking and carries that binding through its own submission/reservation commit. A request and each execution are independent typed obligations: `prepare` acquires the request and optional execution together in one Projects transaction, before committing the dependent Production work. An existing open request can protect multiple executions; no new execution can attach to a released request. Recheck the input and compare the complete saved binding before adding anything. Identical retries return durable state, including `Released` or `Printed`, without rearming; the same ID with a different profile, source, plate, original reference, digest, size, format or execution parent is a conflict (if authorized to look it up). A lost reply from either owner is not failure: keep the exact binding, ask `status` under the recovery grant, or repeat only the same authorized preparation, never retarget or cancel on timeout. A healthy same-history `None` establishes no matching obligation only if the identity history is intact. A proof issued for one call is not durable and cannot be reconstructed from the journal.

**Reconciliation and expiry.** `protect_execution` only commits a live hold before the workflow can expose a possible attempt. Machines still owns authoritative attempt/outcome facts; Production owns closure of its request and completion of its recovery workflow. `reconcile` uses existing obligations and verified durable owner facts even after the human's session or resource access is revoked. It cannot create a hold, release another obligation, read original bytes, or schedule a start. Missing replies, a down owner, ambiguous device IDs, and an expired command authorization do not justify release. An uncertain execution stays protected; a known physical outcome with unresolved print association is `AwaitingAssociation`, also protected. Only definitive closure with evidence that no print record still requires the bytes can remove that execution's temporary hold. Request closure prevents new attachments; it does not release existing executions.

**Late print records and restore.** Apply a verified association only for the named execution and exact binding. Deduplicate on the Machines record identity and revision; an older/duplicate update does not create another print, and conflicting evidence is for reconciliation, not a retarget. Commit durable association progress, the permanent pin and any handoff from temporary protection together. A verified recorded association wins over logical release in either order. Do not hand bytes to Storage for reclamation unless authorization to release, association history and all independent protections are verified under a common local reclamation check. A released row is a tombstone, not permission to reuse the ID or erase its binding; retain it while retries, association and reference audits still depend on it. The upload discard/expiry periods ([ADR 0023](../adr/0023-project-app.md#standalone-artifacts-and-print-retention)) do not age out outstanding obligations and are not a replay retention budget. Reject an old or foreign hold with `HistoryChanged` before a status or lookup that might report absence. On divergent restore, disable creation, release and reclamation against unverified history, rotate the Projects generation using restore evidence outside the restored database, and reconcile exact inputs from authoritative journals and retained original objects; if coverage or bytes cannot be proved, report the gap and retain what remains. Never silently rebind a hold to a new generation, substitute a current copy, or recover start authority. The [recorded-print feed](#machines-recorded-prints-v1) supplies positive retention evidence; the concrete retention budget, cross-owner terminal evidence and restore orchestration still need owner conformance tests.

**Projects implementation.** [`LooseInput`](../../apps/projects/service/src/library/artifacts/protected_input.rs) implements the `resolve` and `prepare` operations for the shipped input shape: a private, inspected loose G-code artifact. It uses Host's `Submit` decision and Projects' artifact ownership before checking bytes. Both release grants and a Projects-audience caller are required. Verification reuses Projects' original storage and the holds use the same table, cleanup and removal checks as existing references. Legacy socket references are not interpreted as v1 holds: they lack a recorded v1 history and execution parent. An exact preparation retry reports the saved state; it does not authorize reading bytes or operating a machine.

**Status reads.** `LooseInput::status` implements the exact background lookup for
an existing loose-input request or execution, including when the original
session has ended. It verifies the recovery grant and Projects history before
reading the hold and compares the same immutable binding as acquisition.
Legacy references are not v1 obligations. Reading does not change a hold,
verify bytes, establish a machine outcome or authorize release.

`InputPreparation` and `HoldStatusReader` are separate, narrower interfaces
with the same operation semantics. Neither changes the published
`ProtectedInput` or `Retention` trait. [Production's journal](production-queue.md#internal-request-input-preparation)
uses these interfaces for request-only preparation and read-only recovery,
not a retry on lost receipt or a deployed write path.

**Compatibility and evidence.** [The Projects integration suite](../../apps/projects/service/tests/library/artifacts/protected_input.rs) uses a Host identity stand-in and disposable stores for acquisition, status, retry and rollback. The socket and release wiring are unchanged. The remaining `ProtectedInput` execution operations and `Retention` reconciliation and association are not wired; verified owner facts are needed before recovery can close or associate holds. Composition must provide externally verified Projects history and refuse to bind after an unreconciled restore. The contract fixtures do not prove that restore or the cross-owner ordering. Existing [revision](../../apps/projects/service/tests/library/protection.rs) and [artifact plate](../../apps/projects/service/tests/library/artifacts/protection.rs) integration scenarios cover the legacy protections, not new v1 selections.

## Machines dispatch status v1

[`dispatch_v1`](../../crates/contracts/src/machines/dispatch_v1.rs) is the read side of [ADR 0009](../adr/0009-sliced-file-event.md#how-the-instruction-and-the-print-recorded-event-travel), not a send guard or a command. The fresh baselines do not retain the former shared recovery journal. Only a registered Production recovery reader gets `ProductionDispatchGrant`; Machines checks the registration and Production store before disclosing anything. The background read is not tied to the confirming session's lifetime, and cannot authorize actions for that profile.

**Exact read.** Production keeps the lookup binding in its confirmed-instruction journal before attempting the handoff. `status` reads a consistent Machines snapshot for that journal store and generation, issuing Production store and instruction ID, exact Projects `ExecutionHold` (request, execution, Projects store/generation, submitter, source, selected plate and original descriptor), machine and configuration revision, and confirming profile. The immutable instruction refers to the saved review; the read binding does not specify a command payload or validate current readiness, mapping or permissions. Return `Conflict` for the same instruction with a different binding. Use the saved binding, never the latest instruction for a job. Production owns the instruction and reservation; Machines owns the claim, marker and outcome.

| Result | Meaning for recovery |
| --- | --- |
| `Ok(None)` | No such instruction is recorded in an intact same-history journal. It is not proof that an in-flight call cannot still commit, or authorization to retry or release. |
| `Confirmed`, `Claimed`, `Expired` | No marker in this snapshot. `Claimed` is not a second claim opportunity. If authority was lost or expired, any new confirmation needs a fresh review and verified closure of the old workflow. |
| `Uncertain { attempt }` | A marker exists but its result is unresolved, even if the process might have stopped before sending. Keep reservation and input protected; no retry based on timeout, restart, reconfiguration or expiry. |
| `Reconciled { attempt, outcome }` | Machines recorded `Started` or `NotStarted` for that very marker. This does not rearm it, prove a qualified recorded print, settle plate fulfillment, or alone release input. |
| `Unavailable`, `HistoryChanged`, `ReconciliationRequired` | Respectively: the owner cannot serve the read, the binding is for a foreign or divergent journal, or the owner cannot prove status/absence from intact history (for example, a known pruned or quarantined entry). Preserve holds and reconcile; none is `NotStarted`. |

Repeated status reads have no side effects. Once a marker exists it takes precedence over expiry and cannot be removed to make an instruction retryable. Only Machines can resolve it, from durable acknowledgement or independent evidence for that exact marker; a caller-supplied outcome, printer idle or filename proves neither result. Keep entries or sufficient tombstones while recovery can depend on them and never reassign instruction or attempt IDs. After a divergent restore fence the old journal generation. If a marker may have been lost, require reconciliation of the Production journal, retained Machines facts and Projects protections; never rewrite a lookup binding to reach a misleading `None`. An unavailable required owner is not an omitted release component.

## Machines terminal jobs v1

[`automation_jobs_v1`](../../crates/contracts/src/machines/automation_jobs_v1.rs)
reads the terminal events of **one shared machine**, not the Projects
qualification stream. A failed or stopped attempt may never qualify as a
recorded print. The existing Machines session still decides whether it
observed `finished`, `failed` or `stopped`. Loss of contact, replacement,
removal and closure without an outcome do not supply one.

**Authority.** Register a separate `bind()` pair for Automations. Give the
verifier to [`AutomationJobs`](../../apps/printers/service/src/printers/automation_jobs.rs)
with the actual Machines pool, the **same** `Sessions` used for equipment
edits, independently approved recorded-print lineage and an agreed
[`RecoveryWindow`](../../crates/contracts/src/recovery_v1.rs). Subscribe with
the grant before opening rules. Keep that coalescing, payload-free signal in
the trusted release; it authorizes no read. Transfer the grant and owner to
[`jobs::Jobs`](../../apps/automations/service/src/jobs.rs). Do not pass
job capabilities to a browser or reuse them outside a single Host hold.
If Machines is included but the journal cannot be mounted, give the
verifier to `AutomationJobs::references_only` instead. It applies the same
grant, profile and shared-reference checks without a subscription or a
live input. An omitted Machines domain has no such registration.

- Use `admin` with the current [Host Admin hold](#host-automation-access-v1).
  `visible` permits review of shared references, even after removal. `input`
  requires an enabled job rule and an actual configured workshop connection.
  A personal cloud snapshot is not one. Missing equipment has no input.
  Register or resume the Machines sessions before enabling rules. A saved
  connection without a running observer for its exact revision (for example,
  an interrupted edit) is `Unavailable`, not an empty feed. Recover the
  observer before retrying. This verifies registration, not reachability:
  an offline printer can still have committed facts to read.
- Use `execution` with the original enabler's fresh `RunHold`; there is no
  separate machine or rule argument. Check destination access separately
  on both paths. Keep the returned `Input` and Host permission through
  disclosure, commit or attempted send and settlement.
- Binding edits and removal take the machine's exclusive fence before
  history, fleet and grant locks. Readers share the fence, never wait in
  reverse order under Host, and take a short SQL lock to order against a
  cancelled edit's pending commit. A queued edit makes a new read transiently
  unavailable. No Machines transaction, history writer or fleet lock is held
  during delivery. A replacement changes the stream even at position zero.

**Recovery.** Machines migration 10 indexes new append-only `job_events`
in the event transaction. SQLite's reserved writer and PostgreSQL's locked
machine/binding tail assign contiguous committed positions. The index points
to the original event. An identical terminal outcome repeated for the same
job adds no position. A changed outcome must be a new event, never an edit
to an old one. It increments the revision of the same Machines job ID.
Earlier jobs are not replayed on migration; a correction of one is not a
new original. Only ID, revision, outcome and event time cross the boundary.

The feed source derives from the Machines print lineage in a distinct
version namespace, machine, connection revision, rule and rule revision.
Rotate the independently verified print generation after divergent restore
before resuming either reader. Each enable verifies the current tail. Each
subsequent read checks lineage, floor and tail and returns at most the next
position in the admitted prefix. Event time is not order. The existing
journal and index are not pruned today. Before pruning, apply the
[minimum age and position bounds](#recovery-rules) using verified commit age,
retain correction evidence, and advance the floor atomically. A lost hint
does not lose a commit. An expired cursor, divergent source, unsupported
version or missing position stops the rule as `Gap`; never jump to the floor.

Run `cargo test --locked -p printer-service --lib automation_jobs::` and
`cargo test --locked -p prism3d --test automation_jobs` with
`MACHINES_TEST_ENGINE=sqlite` and `MACHINES_TEST_ENGINE=postgres`. The
release test connects real Host, Machines and Automations to fake delivery,
not a running workshop or a printer.

## Machines recorded prints v1

[`print_records_v1`](../../crates/contracts/src/machines/print_records_v1.rs) is the Projects background read of Machines' committed print and association history. The release wires `ProjectsPrintGrant` separately from Production status and Projects' own `AssociationGrant` for applying records. Machines checks it before reading or disclosing availability. With no Machines in the release, Projects installs no subscriber; with no Projects, Machines continues recording jobs with no delivery backlog for a hypothetical receiver. This port cannot read bytes, claim a start, or change a reservation.

**Recording and verification.** Use the [Machines recording decision](README.md#print-history-recording-policy), not a transfer, acknowledgement, queue row or Filament deduction, to publish the first record. A `RecordedPrint` freezes the locally recorded `JobId`, physical machine and observed configuration revision, qualification threshold and recording time. The physical job retains that ID after machine removal or late association; an external print can have no verified link. `None` means only that no association has been verified at this revision. It cannot close a hold.

A `VerifiedAssociation` requires a committed exact dispatch binding and marker, a matching qualifying physical record, and durable, unambiguous correlation of that attempt to that observation. No shipped adapter publishes it. An acknowledgement or manual start reconciliation on its own, matching filename, missing/reused native ID, or a digest shared by two artifacts or plates is not evidence. The adapter must prove the same physical print, attempt, execution and original/plate in owner history before emitting a link, at most one print per attempt and one verified association per print. The Rust constructor checks the shape, not provenance. The already-verified link can be included on the first record or arrive as a higher full revision of that same print. It cannot be retracted or retargeted in v1; conflicting evidence goes to reconciliation, not a second record.

**Order and recovery.** Apply the [v1 replay window](#machines-fdm-usage-v1) with a dedicated feed source ID, distinct from material/usage feeds and the dispatch journal. Commit each print qualification or late link and its contiguous replay position together, reading floor, tail and rows from the same snapshot. No time ordering, mutable view scan, or raw sequence substitutes for commit order. An unsupported row version or an incomplete, gapped or invalid page fails as a whole. Subscribe before the first read; reconcile at startup, after lag and periodically. A notice just wakes a read. `None` starts from position zero, not the floor; paging is bounded to 256 and `more` applies only to the read snapshot. Specify a minimum retained window and size budget before wiring the feed. Pruning cannot turn a gap into proof that no association exists.

**Projects applies positive evidence only.** In one Projects transaction check the trusted source/history and exact existing `ExecutionHold`, apply `recorded_input()` via the retention contract, and commit pin, deduplication and cursor together. Key by feed source and Machines `JobId`, not filename, attempt, or plate alone. An identical or older revision leaves retention unchanged; inconsistent revisions, an already-linked attempt on another print, or a mismatched hold stop progress at that record or enter durable review. Arrival after logical release still wins if the exact obligation and bytes can be verified. Even a healthy empty page says nothing about whether an unresolved execution can release bytes. `Started` with no verified print link is not `ClosedWithoutPrint`. Release still needs separately verified terminal workflow and recording evidence; this feed does not provide it.

**Divergence and evidence.** Fence both Machines history and Projects' own store generation. Rotation invalidates even a checkpoint at the restored tail. Do not restart from the new floor, compare revision numbers across unreconciled timelines, clear permanent pins, or retarget an association to a restored copy. Reconcile against retained immutable owner facts and a verified coverage boundary; if no such coverage can be established, preserve what remains and flag the gap for review. The contract tests exercise read fences, late revisions, deduplication and exact binding. They do not certify adapters, owner transaction order, recovery coverage, or physical execution.

**Machines qualification adapter.** The [Machines reader](../../apps/printers/service/src/printers/print_records.rs)
reads new qualified observations from the existing `jobs` journal, not from the
`recorded_prints` view. The Machines [baselines](../../apps/printers/service/migrations/)
assign each new qualification its immutable position in the same transaction, under
the stream-row lock on PostgreSQL or the writer reservation on SQLite. Acceptance,
first flow, and successful completion share this order. The
record stays on the observed machine revision and contributes only one initial
revision. Pre-cutover records have no replay position; older observations without
an exact binding remain in physical history only. The adapter checks an
independently verified `History` before serving a page, including an empty one.

There is no Projects subscriber or new start path. This adapter does not publish
legacy correlations as v1 associations: they lack an exact v1 attempt and execution
binding. The existing job rows are retained as before; no per-consumer backlog,
duplicate print payload, or new pruning policy is created. Before wiring a real
receiver, agree on retention bounds and restore lineage, and implement committed
late association revisions from Machines' exact attempt journal. None of these reads
proves that an attempted execution can release its input.

## Observations measurements v1

[`observations::measurements_v1`](../../crates/contracts/src/observations/measurements_v1.rs) publishes separate submission, history, and recovery ports under [ADR 0013](../adr/0013-sampled-readings.md). [Measurement scope and recovery](observations-measurements-v1.md) specifies the authority and order rules. The separate [dryer inputs v1](observations-dryer-inputs-v1.md) preserves scoped, commit-ordered power and optional correlated energy evidence through outages and rebinding; it neither joins graphs nor gives a device control right. These are not [#613](https://github.com/prism3d-app/prism3d/issues/613)'s owner or database, [#589](https://github.com/prism3d-app/prism3d/issues/589)'s provider model, or [#590](https://github.com/prism3d-app/prism3d/issues/590)'s routing.

## Observations capture v1

[`observations::capture_v1`](../../crates/contracts/src/observations/capture_v1.rs)
defines per-state capture settings and their impact. The [capture policy](observations-capture-v1.md)
uses measurement identities and Host Admin authorization. Selection happens
before optional recording; a selection is neither a receipt nor a live safety check.

## Observations archives v1

[`observations::archives_v1`](../../crates/contracts/src/observations/archives_v1.rs)
reads one series and time interval from a finalized print or drying archive.
The [read boundary](observations-archive-chunks.md#authorized-session-reads)
requires both current Host permission and the registered domain's decision.
It does not give the consumer a Storage reference or a recovery grant.

## Storage managed objects v1

[`storage::objects_v1`](../../crates/contracts/src/storage/objects_v1.rs) defines the owner-facing byte lifecycle in [ADR 0029](../adr/0029-managed-storage.md) for [#616](https://github.com/prism3d-app/prism3d/issues/616): exact placement reservation, staging and verification, publication of a readable reference, range reads, release and recovery. [Storage lifecycle and conformance](storage-objects-v1.md) specifies authority, retries, restore and pin semantics. It has no database/image operations; [snapshot pin and read](#installation-snapshots-v1) use a distinct scope. This is not #616's registry, credentials, migrations or adapters, #617's caller/move migration, or #618's quota or reclaim engine. It does not add a network API.

## Storage warnings v1

The release can give the notification worker a read-only
[`storage::warnings_v1::WarningSource`](../../crates/contracts/src/storage/warnings_v1.rs)
from `LocalRegistry::warning_source()`. It lists enrolled destination IDs and
samples one at a time. It exposes no address, paths, credentials, private
content, owner grants or Settings mutations. Do not expose it as a browser API.

Each sample pairs the saved rule with [Storage's decision](../../storage/service/README.md#capacity-and-quotas).
`Low` includes equality; `AboveThreshold` is a measured recovery. `Disabled`
means low-space warnings are off. `NoLimit` cannot evaluate a saved percentage.
`Unavailable` reports failed destination verification independently of low
space. An error, such as an uncertain accounting read or a conflicting edit,
is neither a measurement nor evidence of recovery.

For [#9](https://github.com/prism3d-app/prism3d/issues/9), the
[Storage worker](../../storage/service/src/registry/warnings.rs) samples
on startup and one minute after each completed sweep. The local Host
[mount](../../host/service/src/storage/mount.rs) starts it once for Printers
without Projects and for standalone Filament (local sign-in or Supervisor).
Never open a second Storage catalog: when Projects owns the registry in
another process, it does not have this in-process Host port. Those releases
still need shared release composition. No browser request, clip migration,
or backup operation starts a sweep.

Storage records independent low-space and unavailable episodes on each
location. The worker samples all locations before the first delivery wait,
then offers **only a currently observed** warning to each
enabled Host destination, including a newly enabled one. It reuses the
same action ID until recovery and consults Host receipts before dispatch.
A failed, pending, uncertain or completed attempt, a changed revision, or a
failed receipt read is not permission to send again. Storage rechecks the
episode and location revision after that read. Host provisionally claims
the exact destination, then waits up to two seconds for Storage to hold
the active action through the receipt commit. Any capacity edit requires
a new sample, even when the rule stays enabled. Off, removal, or recovery
before this hold rolls the claim back; a later edit cannot recall the
committed attempt. Cancellation never releases the hold during commit.
Both owners release their writers before provider I/O. Never call Host
from inside a Storage transaction. For divergent restores, use the
[deployment suspension and reconciliation procedure](../../deploy/alpha/deployment.md#suspend-storage-warnings-during-recovery)
before starting any application process.

## Host consumer configuration v1

[Host consumer configuration v1](host-configuration-v1.md) adds scoped task execution for AI, reverse source-binding checks and Production's non-interactive submitter grant evidence. These are not generic secret/config reads. Printer-only preferences remain Machines state. A current decision is not a transaction fence or long-lived stream grant.

## Machines readiness and placement v1

[Machines readiness and placement v1](machines-readiness-v1.md) separates read-only work eligibility and conditional physical placement from current display and the protected command. Filament must compare and hold the exact machine/position evidence through its own placement commit. Production cannot turn saved readiness into start authority.

## Filament stock, ledger and drying v1

[Filament stock, ledger and drying v1](filament-owner-v1.md) are the ports for inventory, places, attribution/reassignment, and drying results. Scoped placement/stock reads and optional Production matching do not reserve stock or grant a device action. Machines facts and Observations detector inputs support Filament-owned application and correction; neither upstream owner writes inventory. [`sensor_bindings_v1`](../../crates/contracts/src/filament/sensor_bindings_v1.rs) gives the registered source the exact saved sensor assignments and holds unchanged assignments through publication. It gives no device-control or inventory-write authority.

## Production and Machines protected dispatch v1

[Protected dispatch v1](protected-dispatch-v1.md) specifies Production's exact reservation/confirmed instruction and Machines' stage, review and protected command ports. It fixes the writer fence and order (grant, reservation, current machine, fresh bed review), single-use claim and pre-wire marker, separate status recovery, and no replay or restoration of command authority. Without continuing writer order the system cannot send.

## Workshop rules v1

[`automations_v1::Rules`](../../crates/contracts/src/automations_v1.rs) is the
Admin-only in-process API for shared revisions, read-only preview and recent
decisions. [Owner operation and remaining integration](automations-v1.md)
describes the recovery fences and the separate owner-image v2 port. No
package installs Automations or publishes a partial snapshot.

## Installation snapshots v1

[Installation snapshots v1](snapshots-v1.md) specifies Host coordination of a recovery point across installed owners. Each owner contributes a consistent local image and exact managed references. Storage [protects exact versions](storage-objects-v1.md#snapshot-pins) through external copy, tiering and restart, not just a list of mutable paths. Only a complete authorized capture is ready. Release drops only that snapshot's protection, never live owner data.

## Owner implementation and migrations

| Follow-up | Runtime work, not an additional contract or an HTTP API |
| --- | --- |
| #566 | Extract Host while preserving current identity, provider, preference and grant behavior. No caller may rely on an unfenced check in place of an existing writer lock. |
| #537 / #538 / #539 | Move callers, use opaque IDs rather than peer FKs, apply and checkpoint owner facts locally, and separate fresh baselines without importing earlier data. Exercise real store failure and recovery with disposable owners. |
| #569 | Implement Production and protected-start coordination with all current writers. Prove durable marker and single handoff using disposable stores and an in-process or loopback device. |
| #589 / #590 / #613 | Implement provider adapters, commit/notice routing, Observations history, selection and pruning. Capture archives and generic multi-series joins are not used for today's detector or graph crossings. |
| #616 / #617 / #618 | Implement the registry, byte verification, destination/capacity checks, Projects collection binding and moves, and reclaim. Collection and tier policy are not a new object-identity scheme. |
| #622 / #544 | Implement coordinated consistent exports, external handoff and deployment recovery. No native backup scheduler or restore engine is part of this contract. |
