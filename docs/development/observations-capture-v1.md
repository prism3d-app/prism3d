# Observations capture policy v1

[ADR 0013](../adr/0013-sampled-readings.md#capture-policy) separates the
live reading from what the workshop records. The
[contract](../../crates/contracts/src/observations/capture_v1.rs) and
[Observations policy](../../observations/service/src/capture.rs) implement
that decision in process. No installed product uses this policy yet.

## Editing and preview

Only the trusted owner holds `Capture`. Expose `settings`, `preview` and
`apply` to the Settings adapter, not the producer registry or buffers. Each
operation checks `Action::Administer` with the registered Host identity using
the current caller. A preview is not a permission to save.

1. Start with a copy of `Settings`. Create named profiles from sparse schedules
   or presets. Monitoring only explicitly disables all recording. Diagnostics
   selects full history; Full archival selects full archive input. Both inherit
   all other purposes. None changes polling or the print recording threshold.
2. Assign the same profile ID to several devices in one edit. Each device is
   scoped by source and generation. Remove an assignment to return to workshop
   choices without deleting overrides. Each `(phase, purpose)` resolves
   separately: exact series, device, assigned profile, workshop. Delete a
   cell to inherit; `Off` wins like any other value. Missing workshop cells
   are off. `resolve` supplies the value and its origin.
3. Preview the proposed settings against all registered series, including
   currently inactive phases. Each changed cell shows its previous and proposed
   origins and values. Detector changes also identify the affected rule inputs
   on each exact binding. Masked cells do not change.
4. Apply the entire edit against its original revision. Every accepted edit,
   registration or retirement invalidates that revision. Refresh after a
   conflict; never retry by transplanting the stale edit onto a fresh token.
   A missing profile, invalid name, stale revision or failed authorization
   changes nothing.

For the browser-facing read, preview and save shapes, see the
[Capture settings API](capture-settings-api.md). The release gives that
adapter only the administration port on its existing recorder.

## One capture window

The release supplies one trusted, serialized policy per installation. Start
with recording off. Register a normalized [series](observations-measurements-v1.md)
once with its complete set of current resource bindings and detector
requirements. Give the producer only its matching grant. Retire a removed
series before replacing its source. Re-register on a binding change, not on a
profile edit: this fences the prior grant and starts a fresh sampling window
and pre-event buffer. Before ending a window, account for any coverage loss.
These owner operations do not replace source activation, a binding fence,
or authorization for any read.

- The owner supplies effective times, not the Settings client. An edit or
  transition cannot predate a selected observation in the affected window.
  Validate source clocks before capture; do not trust future timestamps.
  Report phase transitions even during silence. A mode change starts a new
  sampling baseline.
  An unrelated change does not. Inputs older than the current mode window
  cannot fill its gaps. Call `select` once per new normalized input, **not**
  on replay or retry. Feed live safety checks independently of its result.
- `Full` selects every received input in scope. `OnChange` compares the whole
  reading, including target, quality and availability. Interval sampling uses
  observation time since the last selection and keeps explicit outage and
  recovery edges even inside the interval. Late evidence can be selected
  without moving the change baseline or interval timer backwards. Compare
  consecutive arrivals as well, so an outage and recovery in one delayed
  batch both survive. If a late change means a skipped observation could
  have been the recovery, report interrupted coverage rather than backfill.
  Unchanged readings advance the change baseline, not the interval timer.
  No timer manufactures a value.
- `select` identifies the purposes sharing this input. Only the pre-event
  buffer retains a window of readings here. The [effective limits](capture-settings-api.md#graph-history-and-pre-event-bounds)
  cap both age and number per series. Age follows observation and control
  times, not delivery order. Keep the inclusive time boundary, then evict
  oldest arrivals first for capacity. Apply both bounds even on edits and
  phase transitions without new readings. At an event, check age again
  against the opening time. Off stops additions without erasing prior
  evidence; normal expiry still applies. Never infer archive selection
  from a buffered or graphed value.
- `interrupted` records a disabled span even without an input. An archive
  that skipped a reading cannot claim lossless coverage. `rule_inputs`
  distinguishes current eligibility from a prior policy interruption. A late
  input outside the detector window breaks continuity only for rules whose
  bindings include that time. It does not change their configured eligibility.
  A change edge cannot prove periodic evidence and periodic samples cannot
  prove every change. Do not raise the capture rate to satisfy a rule.
  Sufficient policy alone says nothing about freshness, outages, successful
  storage or safe operation.

## Durable selection

Use `Observations::recorder` for the durable path. The
[recorder](../../observations/service/src/capture/recorder.rs) owns the
in-memory sampler, not a second journal. Supply the release-bound Host
identity, activate the source and register all of the current bindings before
admitting readings. Use `policy()` to read or preview, and the recorder's
own `apply`, `transition`, `submit` and `retire` to change state. Retire a
series before replacing its source.

- Schema 4 stores the versioned configuration, control boundaries and purpose
  flags in the Observations database. The installation starts with recording
  off. An edit and all of its active series boundaries commit together.
  An unknown policy version, corrupt profile or failed lookup is not a
  request to start over with defaults.
  The existing V1 document also carries explicit retention choices in the
  same snapshot. A stored document without them has no overrides. Reopening
  with a smaller recorder cap than a saved choice fails rather than silently
  changing it. No in-memory prefix, producer authority or edit token is restored.
- A series registered for policy capture cannot accept new input through the
  unrestricted measurement writer, even during an off interval. The owner
  checks the producer and source generation, then reconciles prior evidence
  before committing any change to sampler state. One `Committed` receipt
  shares the selected reading across history, detector and archive purposes.
  An identical retry is `Duplicate` without advancing the sampler, sending
  a hint or applying the new policy to the original input. A changed retry
  is a conflict. `Transient` means there was no durable destination. Do
  not resubmit it: neither all-off inputs nor pre-event-only values enter
  the journal, and the bounded pre-event buffer is deliberately volatile.
- The database checks the recorder's epoch in the same transaction as each
  control change or durable input. Only after success does the recorder
  install its proposed state. A stale recorder cannot overwrite newer
  decisions. After an uncertain `submit`, the standalone producer must
  retry the original grant, ID and evidence before other work. Only a
  confirmed matching receipt at the next epoch advances the existing
  sampler; a rollback permits the original append. A conflicting retry
  cannot consume that pending decision. Reload and rebind after a lost
  control commit or divergent epoch, never transplant a detector window.
  The epoch is not a restore witness.
- The printer adapter keeps one pending operation across the commit await.
  Before another poll, retirement or policy operation, it locks and reloads
  the durable policy. An unchanged epoch leaves the sampler untouched.
  For the next epoch, only the exact receipt, active generation and saved
  registration can advance the original sampler. A lost control reply or
  intervening change invalidates the live grants and requires fresh channel
  registration. A failed append cannot consume a committed expiry hint:
  the next successful handoff for that series delivers the invalidation.
- After restart, load the approved choices, not the old process's permits,
  edit tokens or in-memory sampling baselines. Re-register at a fresh time
  strictly after accepted evidence. On resuming an active window, the owner
  marks unproven graph coverage `Unknown` after the last receipt or control
  boundary until registration. Explicit off remains `NotCaptured`. Neither
  gap can extend a measured outage or be hidden inside a display mean.
  Detector replay across a disabled or unverified span returns `Gap`, not
  an empty successful page. A separately authorized interval with continuous
  capture can still be replayed.

## Detector recovery under contention

Bind [`capture::recovery`](../../observations/service/src/capture/recovery.rs)
to the **same** standalone recorder used for submission and Settings.
Both interactive and background reads try the recorder without queuing
under Host or binding fences. Contention or an unresolved commit makes
the input `Unavailable`, not empty. Admission verifies the durable policy,
source generation and exact registered requirement under the recorder
mutex. The reader then pins that series' window, not the mutex, for the
scoped tail, replay, disclosure, delivery and settlement. Other series can
still commit, including devices on the same source.

- Retain the reader and the original Host, deployment and domain holds
  through the whole operation, including any work that outlives caller
  cancellation. Dropping the last reader releases the window. Binding
  edits, source activation and replacing the whole recorder still require
  the release's shared write fence. A second recorder bypasses exclusion.
- A full Settings edit writes boundaries for every registered series.
  While a window is held the save returns `Conflict` before staging;
  inspect again after settlement. Re-registration, retirement, transition
  and submission on the held series return `WriteError::Unavailable`
  without waiting for delivery or changing the sampler.
- Do not wait for the recorder while holding a fence needed by delivery or
  settlement. Use `try_lock` there, release the outer fences on contention
  and retry under fresh authority. Never call capture from dispatch.
  Keep a bounded, ordered publisher backlog: retry the original grant,
  ID and evidence before advancing that series. Do not discard an outage,
  copy a retry to a replacement binding or treat refusal as a receipt.
  If the backlog cannot be preserved, stop and account for the interruption
  before re-registering; the old checkpoint cannot cross the new window.

## Integration boundary

The [printer integration](observations-measurements-v1.md#selecting-the-printer-history-owner)
uses this API without turning on packaged capture. Machines orders edits
against poll submission and rechecks workshop access before returning graphs
and sending sample notices. The archive flag is a selection, not a finalized
session or a Storage reference. [#478](https://github.com/prism3d-app/prism3d/issues/478)
owns the [deployment witness and writer fence](snapshots-v1.md#release-custody-and-deferred-cleanup)
for package activation.
[Printer history](https://github.com/prism3d-app/prism3d/issues/615),
[archive finalization](https://github.com/prism3d-app/prism3d/issues/620)
and [Settings](https://github.com/prism3d-app/prism3d/issues/624) are separate
integrations. The [session archive extension](capture-settings-api.md#session-archives)
binds optional selections to exact owner-approved Storage policies, without
changing the schedule-only contract or enabling package workers.

The [session selector](observations-archive-chunks.md#selecting-a-session)
freezes requested pre-event evidence and reads only committed archive inputs
for the verified attempt interval. The [archive journal](observations-archive-chunks.md#session-publication)
links a sealed selection to a qualified print or drying session after
reopening the verified Storage objects. It does not decide which inputs
qualify, whether an attempt counts as a recorded print or who may read it.

Run `cargo test --locked -p prism3d-contracts --test capture_v1` for the public
choices and `cargo test --locked -p prism3d-observations --test capture` for
the fixture producers, Host decisions, previews, transitions, binding changes
and durable restart and failure cases on both engines.
