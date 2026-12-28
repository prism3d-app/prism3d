# Observations dryer inputs v1

[`observations::dryer_inputs_v1`](../../crates/contracts/src/observations/dryer_inputs_v1.rs) is the in-process [#535](https://github.com/prism3d-app/prism3d/issues/535) submit and replay contract for Filament's automatic power detector. It does not change [measurements v1](observations-measurements-v1.md), which has one series per grant and cannot associate two readings atomically. [Observations](../../observations/service/src/dryer.rs) implements both ports in the installation owner. No package switches the live publisher or detector to these ports yet.

## Owner implementation

- Give the registered publisher `dryer_writer` with the verifier from
  `bind_dryer_writer`. Give the detector `dryer_reader` with the verifier from
  `bind_dryer_reader`. Keep `subscribe_dryer` at the trusted router. It carries
  only a binding, not readings or authority. With no listener or after lag,
  recover from the last durably handled cursor.
- The owner verifies the grant and held scope before database access. The
  dispatched write retains the same Filament guard through transaction
  completion even if the caller drops the reply. It takes the same source
  lock as measurement writes and generation replacement. Retry uncertain
  commits with the **same** ID and evidence.
- Schema 2 adds streams keyed by place, source generation and both exact
  meter assignments. An absent energy assignment has its own unique key.
  Each stream stores one immutable versioned row per input. SQL null watts
  means unavailable; null kWh means no counter in this projection. Neither
  depends on graph capture. The input and its position commit together.
- The same snapshot supplies receipt counts, visible bounds and a page of
  at most 4,096 pairs. The observation interval filters the stream **before**
  assigning visible positions. A missing receipt blocks new IDs and replay;
  retaining expired receipts still permits exact retries. This owner does
  not choose an expiry schedule, prune evidence or repair a divergent store.
  Schema 1 upgrades in place. Missing tables in an already upgraded database
  are not an invitation to create an empty log.

Run `cargo test --locked -p prism3d-observations --test dryer` for both engines,
including the PostgreSQL cancellation test, and `cargo test --locked -p prism3d-observations --test snapshots`
for replay from restored copies. These use fixture assignments, not provider
connections. Filament still owns the binding fence, detector and durable
acknowledgment. The release must supply independent restore evidence.

## Filament owner integration

The release chooses **one** input mode for the existing Filament worker.
Packages still use the local inbox below. A change of feed is an exclusive
handoff, not a live toggle. In **either** direction:

1. Keep the old release in charge. Finish assisted timers, even on dryers
   without sensors. Let automatic runs finish or enter review. Stop and
   join the publisher. For ordered inputs, resolve pending, refused and
   uncertain publication and drain assisted temperature separately
   (see [paired refresh](#paired-refresh)). A clean inventory cannot prove
   an external publisher has drained.
2. Have an Admin disable every detector through the old release. This drains
   under the detector lock; let the worker catch up and retry a partial
   drain. Explicitly unlink **all** legacy bindings or detach **all** current
   channels with their reviewed revisions, including climate-only assignments.
   Unlinking alone leaves settings enabled. Stop the old worker and exclude
   edits before handing over inventory. Never run both writers together.
3. Check the migrated inventory before starting the new monitor.
   [`Sources::check_inventory`](../../apps/filament/service/src/place_climate/source.rs)
   runs at `Sources::ordered` registration, before Workshop starts its local
   monitor and at Filament worker startup in all three releases. It rejects
   the other feed's assignments, detector state, active timers and undrained
   local evidence. It does not clear them. Resume the original mode to finish
   the handoff. Same-mode restarts retain timers and detector progress.
   Retired channels, completed sessions, peak witnesses and interrupted
   sessions awaiting review are history, not open assignments or active runs.
4. Review and select devices afresh, then enable detection. Never infer
   channel identity from an entity name or reuse a previous assignment or
   checkpoint. Returning to the local inbox requires a new selection from
   Home Assistant discovery.

For an installation using ordered inputs:

1. For local admission, register `PlaceDevices::local` with
   `|owner| refresh.filament(owner)` on the same `PowerRefresh` that
   publishes the readings. Pass `edit` the original caller and reviewed
   edit. The [devices v1](devices-v1.md) port holds Admin and source
   authority through the interval change. A place cannot mix legacy and
   capability assignments. `PlaceDevices::current` serves live readings;
   it does not feed the detector. Supervisor ingress admission is not a
   local grant. Do not expose device operations without a revocation fence.
2. Supply `Sources::ordered` with the inventory pool, detector issuer,
   corresponding Observations reader, `DetectorCapture` and installation
   UTC clock. Keep the stable reader ID on restart. The existing
   Admin configuration enables the assigned power meter, optionally paired
   with cumulative energy from the same source generation. Disable detection
   before editing either meter. Each assignment retains its own revision.
3. Use [`mount_ordered`](../../apps/filament/service/src/place_climate/mount.rs)
   for a controlled inventory with Workshop, standalone or Supervisor
   admission and no legacy sensor monitor. Start one [paired publisher](#paired-refresh)
   per connection. Use the before/after protocol below. The
   second read holds the original places against edits, disablement and
   removal through publication. Order source retirement at Host and
   Observations as well; dropping an in-process registration is not a
   source fence.
4. The [worker](../../apps/filament/service/src/automatic/worker/ordered.rs)
   reads one bounded page per enabled dryer per tick, without holding the
   inventory writer. Before applying the answer, it locks settings and
   rechecks the assignment scope, review flag and original checkpoint.
   At the tail, expiry uses the clock from before the read, never a later
   delivery time. No wall-clock expiry occurs mid-backlog.
   It retains closed visits until the last applied
   observation or the start of a pending run, whichever is earlier. It
   commits the exact checkpoint with the detector, session and visit effects.
   Unavailable or denied replay advances nothing. Background scans retry;
   a reviewed manual finish or Admin disable can still interrupt tracking
   without assuming standby. A manual finish during an outage keeps the
   checkpoint and flags the input for review instead of replaying the tail.
   A manual action encountering a partial page returns 409
   (`dryer_recovery_in_progress`) and rolls back; retry once the worker
   has caught up. A stale timer revision is 409 (`dryer_session_changed`).
   A broken history, expired checkpoint
   or ambiguous observation order stops before the affected page.
   The private dryer read reports `input_review: true`; an active automatic
   run needs review without a finish time and an assisted timer stays open.
   An Admin can disable or save the detector again to start a new interval.
   This clears the input flag, not earlier sessions or their review status.

### Detector capture

The release supplies the effective [capture policy](observations-capture-v1.md)
for the exact detector interval. `DetectorCapture` checks for every reading
of power and any configured energy series, independently of graph history.
Its window must include past interruptions, including off/on transitions
without a poll. A new setting cannot repair an old window. Deny continuity
if the release cannot reconstruct it after a restart.

The first check excludes disabled scopes from the queue. The second check
holds the policy and inventory guards through the Observations commit.
If capture is disabled during provider I/O, that second snapshot omits
the pair. The publisher can remain `Idle`: this is not `DryerStatus::Gap`
and does not invoke the interruption callback. Never rely on publisher
status to detect capture loss. The worker checks policy on replay even
during silence and records `input_review` for an interrupted or insufficient
window, not a zero, synthetic outage or backfill. A permanent publisher
failure separately invokes the release's interruption callback.
Both policy callbacks must be nonblocking. The fixtures exercise these
obligations; installing a durable policy adapter is not part of this mount.

### Paired refresh

After activating the Observations generation, pass the existing
[`PowerRefresh`](../../host/service/src/power.rs), its `SensorSource` and
`|access| observations.dryer_writer(access)` to
[`Sources::monitor`](../../apps/filament/service/src/place_climate/monitor.rs).
It binds the source once and registers both the pair and temperature paths.
This does not require a graph selection, Machines or a browser.
Use `home_assistant` for the shared local identity transaction, `tasmota`
for a direct plug, or `independent` for a `PowerProvider` with separate
admission. Never start a second monitor to collect the other meter.

- The refresh takes the assignment snapshot before one provider request.
  The [projection](../../host/service/src/power/projection.rs) accepts a
  counter only from that validated batch, with matching source revision,
  fresh measured kWh and exactly the power report instant. Separate Core
  devices with clock skew can therefore lose optional energy, not watts.
  A rejected older report cannot supply the retained live value, even if
  its timestamp matches. An energy update never amends an earlier power ID.
- Each attempt holds the original power target (and checks the counter
  target if used), retains that configuration without locking live slots,
  then intersects the original snapshot under Filament's lock. A closed
  scope cannot pass its projection to a new assignment. The monitor owns
  submissions until they finish even when the shutdown waiter goes away.
- [Assisted temperature](assisted-temperature.md) uses the same snapshot
  and immutable batch. Its write settles **before** paired dispatch under a
  separate source hold. The inventory transactions never nest. A temperature
  source without power still publishes on its own schedule.
- Inspect `Refresh::dryers` on the latest report separately from transport
  health. `Refused` retries the exact input at the next poll. Recovery stays
  behind a refused outage. A single FIFO retains up to 64 polls per source,
  including the in-flight head. It never coalesces detector transitions.
  A permanent pair refusal or unverifiable pair provenance latches `Gap`.
  Host sets the unresolved pairs aside for reconciliation and stops
  collecting pairs. Valid temperature observations for assisted plans on
  that source can still settle. A source or temperature failure that
  prevents safe publication can stop both. `Gap` is not an outage reading
  or a substitute for the worker's capture checks.

Await `PlaceMonitor::retire` before replacement. Resume a cancelled drain
on the same monitor. Pending evidence is not durable across process loss.

- `Ok(())` confirms the writes settled and the temperature slot closed.
- `DrainError::Unsettled`: inspect `unresolved()` and `retry()` the same
  owner on a transient refusal. An interrupted write may have committed;
  retry its original ID, not a new projection.
- `DrainError::Gap`: `retry()` refuses. Inspect the stopped owner and
  reconcile under exclusive release custody. Once the affected detectors
  have entered review or been disabled, `retire_after_review()` closes the
  temperature slot, transfers the outstanding evidence as `ReviewedGap`
  and releases the registration. This never turns the old gap into a
  clean drain. Account for the returned evidence under the original
  assignments; do not replay it on a replacement.
- `DrainError::Monitor`: the monitor drain or temperature settlement
  could not be confirmed. Keep the registration fenced. Rebuilding it is
  not proof of a drain.

Run `cargo test --locked -p filament-service --test locations automatic::ordered`
with `FILAMENT_TEST_ENGINE=sqlite` and `postgres`. The production publisher
exercises an authenticated loopback Core and a direct stand-in, real
Observations pair storage without graph capture, refused and lost receipts,
and simulated reader gap and expiry responses. This does not establish a
release recovery budget, restore witness or installed wiring. Do not switch
packaged deployments until those paths and the Host permission fences are wired.

## Packaged local inbox

1. The Home Assistant monitor's [subscription](../../crates/home-assistant/src/observations.rs) wakes a validated provider read; the event payload is not a reading. The [publisher](../../crates/home-assistant/src/observations/storage.rs) holds the current Host source while Filament verifies the exact bindings and commits the readings in its own database. The [device reader](../../shared/home-assistant/src/devices.rs) checks entity ownership, role and units, and accepts only cumulative energy (`total` or `total_increasing`). A linked role with no usable reading publishes null evidence. The startup/disconnect reset durably clears previously available values, before a reconnect can overwrite that boundary.
2. Filament's [baseline](../../apps/filament/service/migrations/postgres/0001_filament.sql) captures the power role for the exact source, binding revision and entity, starting at the detector's `enabled_at`. It pairs watts or null with optional usable kWh from the role validated against **its own** binding revision and entity at the same place and source. The capture sees both rows of the multirow projection and uses an absolute time difference of less than one second. That is the local SQL correlation window, not a generic tolerance for joining independent series. Saved roles allow separate devices for power and energy.
3. The [worker](../../apps/filament/service/src/automatic/worker.rs) drains that durable inbox under a dryer lock, orders pending inputs by observation time plus sequence, and commits detector state and session/spool results with removal of those inputs. The [detector](../../apps/filament/service/src/automatic/detector.rs) uses sustained fresh power for boundaries, ignores non-increasing observation times, and interrupts on unavailable power, a change of power meter revision or 90 seconds of staleness. Reconnect is not standby. It uses energy only as counter evidence from the relevant boundaries with matching energy revision and no observed counter reset invalidating that evidence. Filament owns those decisions. Assisted temperature uses a separate single-role capture, not a third member of the pair.

## Exact binding and evidence

- `DryerInputBinding` names one Filament `PlaceId`, one exact power `MeterBinding`, and zero or one exact cumulative-energy `MeterBinding`. Each meter includes its own `BindingRevision` and normalized `Series` (source, source generation, device, capability and channel). The meters share a source generation, not necessarily a device or revision. Changing only the energy assignment changes replay scope; it must not be presented as a new **power** revision. Neither scope nor evidence exposes provider addresses, entity labels or credentials.
- `DryerInputScope` adds the authorized half-open `[from, until)` observation interval. Filament derives it from its saved binding/effective revisions and enablement; an open end does not permit reading before `from`. Disabling, reconfiguring, returning to a previously used meter or replacing either assignment cannot reopen a predecessor interval. A changed interval or meter assignment requires a distinct scope and explicit recovery; do not transplant an old cursor. If an authorized, narrower historical scope cannot be recovered with proven coverage, report that instead of skipping unprocessed inputs or carrying a run across an unknown boundary.
- One immutable `DryerInput` is anchored at the power observation time and names its exact binding. Required power is measured nonnegative finite watts (including real zero) or explicit `Unavailable`. Optional energy is nonnegative finite measured cumulative kWh from the **same validated projection**, or `None`. A valid projection can contain unavailable power; do not omit it or make it zero. An energy-only update creates no input. A bound counter with unusable/absent evidence leaves power evidence usable and does not carry a prior counter forward. No estimates, targets, energy deltas or downsampled values enter this contract.
- Both saved meter assignments must agree with the captured projection at its power-time anchor. The legacy time check is not sufficient proof on its own in an independent store. The publisher establishes both roles from one validated provider read, not from independent `measurements_v1` submissions or latest queries.

## Reverse binding read and pair submission

1. Release composition registers the projection publisher to one normalized `SensorSource` (source ID and generation) with [`filament::sensor_bindings_v1`](../../crates/contracts/src/filament/sensor_bindings_v1.rs). Filament verifies the corresponding `SensorBindingGrant` before checking state. `SensorBindings::current` returns the source's saved place humidity, temperature, power and cumulative energy channels as exact `BindingScope`s, and enabled detector pair scopes derived from those assignments. This is neither provider discovery nor a lookup of another source. A current source without bindings returns an empty snapshot; an unregistered, stale or unverifiable source is an error. The provider adapter owns the mapping from normalized IDs to its provider selectors and keeps the connection and credentials.
2. Run provider I/O without a binding hold. Call `SensorBindings::hold_unchanged` with the before snapshot after I/O. Under a fence shared by all relevant Filament edits (including detector enablement), read the current assignments and return only the exact intersection. New, removed or edited assignments cannot borrow evidence from the old request. In particular, changing or disabling either meter's pair scope drops that whole pair even if an individual power or climate channel survives. A refresh for the replacement starts from a new snapshot. A binding race is not a measured outage or license to conceal a break in required capture. An independent second read, followed by a commit outside the fence, is not enough.
3. Use `DryerInputProducer` to issue a `DryerInputWriteGrant` for one exact, held enabled scope. `DryerInputWriter::submit` verifies the write grant and Filament hold before inspecting replay or receipts, then fences the current source through the real Observations commit. The binding hold lasts through that short publication, never provider I/O. Replacement of the source must use an ordered fence as well; a binding hold is not a Host source hold or evidence that Host credential revision equals source generation. Cancellation, timeout, or dropping the call must not release protection while a late write can still commit. The port grants neither standalone series submission, replay access nor device control.
4. `Committed` acknowledges immutable durable acceptance of the pair and its scoped replay position together, including any unavailable power and missing counter state. Identical evidence under the same binding and stable `DryerInputId` returns `Duplicate` with no second position; changed evidence is `Conflict`. Only reconcile a retry after checking authority, currentness and exact identity. Pruning graph history is not proof an ID was never accepted. Return `IdentityUnverifiable` if durable receipt or fenced retry-domain evidence cannot establish a possibly accepted ID; return `Unavailable` if commit or coverage cannot be established. A lost reply may follow a commit: retry the same evidence and ID, never mint a substitute. There is no cross-owner transaction or retention duration specified here.

## Reader authority and replay

Release composition gives a `DryerInputIssuer` only to the registered **Filament detector** and gives its paired `DryerInputAccess` to Observations. It binds one durable `DryerReaderId` to that reader; do not recycle it for a different consumer. A fresh registration on restart keeps the reader ID but uses new process-local authority. Verify `DryerInputGrant` before looking up history or reporting availability. A reminted pair, history/recovery grant from `measurements_v1`, raw place/reader ID, timestamp or cursor confers no permission. The issuer uses Filament's saved detector policy, not arbitrary client parameters. There is no human, device-control or graph permission on this port. The adapters must order scope replacement/disablement against answer use and Filament's local commit; a process-local proof alone cannot establish revocation ordering. If that ordering cannot be established, discard the answer rather than applying stale evidence.

`DryerInputReplay::catch_up` reads immutable **pairs** in a contiguous, reader- and scope-visible commit order. Do not filter a global position stream after pagination, calculate order from event time, or use a raw sequence that can skip a late commit. Read rows and the retained floor/tail in one consistent owner snapshot with known coverage. Stream positions are scoped even if several authorized bindings share underlying measurements. An input committed later with an older observation time still occupies a new position; Filament must not silently let replay reorder, hide or recast it as standby.

The cursor pins contract version, reader, exact pair binding and interval, installation history, restore timeline and last delivered position. `None` means position zero, not "start now" or "start at the floor". The page is an entire checked prefix bounded by the caller's positive row limit. It may be short, advances only to the last delivered record, and is only empty at the tail. Unknown record versions, duplicate identities in a page, wrong assignments or times, gaps and ahead-of-tail cursors are errors, not partial success. The owner must prevent multiple positions for one input across pages; Filament deduplicates redelivery using the stable input identity in its binding and history.

Before enabling this adapter, the deployment must explicitly select a minimum recovery age and reserve a minimum size budget for covered, enabled detectors, based on their accepted input workload. Provision the budget to sustain the declared age at that workload; verify it independently of graph capture and without assuming an unbounded queue for an omitted Filament. Expiry after the declared window is `Expired` when the checkpoint precedes the proven floor. If capacity pressure or failed/disabled capture breaks required coverage, surface `Gap` (or `Unavailable` when the owner cannot establish replay state), never a fabricated outage input, an empty origin or silent retention shortening. No age/size default or backend is selected here. An omitted integration is handled by composition, not represented as a healthy empty log.

Rotate the Observations restore timeline using evidence outside the restored history before serving data after a divergent restore. Matching tail positions do not authorize reuse. Ordinary restart, connector reconnect and credentials rotation do not rotate the replay timeline by themselves. If lineage or coverage cannot be proven, refuse replay rather than resetting a consumer checkpoint. Filament commits the cursor and deduplication together with its detector/session/spool changes. If it cannot safely apply a late or otherwise ambiguous input, it stops before it or records the ambiguity durably for review. Notices, if later installed, only wake reads; they supply neither evidence nor authority.

## Storage and validation

There is no Storage object in this detector path. [Optional session archives](../adr/0013-sampled-readings.md#optional-session-archives) are a separate, prospective Observations caller. For their immutable bytes, [Storage objects v1](storage-objects-v1.md) already supplies release-registered owner authority, verified publication, exact `ObjectRef` reads and release. The missing pieces are Observations' authorized session-to-object link, format/completeness/expiry, durable intent and restore reconciliation, and coordinated selection and pin/read handoff for snapshots. `ObjectRef` is not a grant, an archive session record, a detector checkpoint or a snapshot pin. This work neither adds a Storage reference format nor defines snapshot participation.

Contract tests exercise the externally callable ports, source-scoped binding intersection, separate write/replay authority, split meter provenance, zero versus outage, exact retry evidence, binding and time isolation, ordered recovery, expiry and refusal. They do not prove a capture implementation. Before cutover, use disposable owner and Filament integration tests to prove provider correlation across separate devices, rebind/source-change/disable races through commit and cancellation, stale or unusable energy, outage followed by reconnect before the worker wakes, graph history off with detector input on, a real recovery coverage failure, concurrent/late commit order, durable consumer acknowledgment and divergent restore.
