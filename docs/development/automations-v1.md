# Workshop automation owner

[`automations-service`](../../apps/automations/service/src/lib.rs) implements
[the in-process rule API](../../crates/contracts/src/automations_v1.rs).
It is a library, not another server, a scheduler in a browser, or a device
adapter. Installed releases do not start the worker yet. Run `cargo test --locked -p automations-service`
with Docker available. The external client uses disposable PostgreSQL, SQLite
files, real Observations replay, and stand-ins for trusted release ports.

## Release composition

Create one [Automations installation](../../crates/prism3d/src/automations.rs)
per release. `Installation::open` takes a lazy registration. Projects skips
it entirely. Printers registers Machines inputs, Filament registers Filament
inputs, and Workshop registers both against a single owner database and
snapshot participant. A product that omits a domain excludes its rules
from the list and refuses direct access with `Missing`. This is not a
permission fallback: a failed authorization check still fails the request.

When a selected domain cannot supply its live feed, keep its registered
reference checks. A current Admin who passes the owner and destination
checks can still list, inspect saved history and disable a rule. The
reference grant supplies neither new evidence nor an empty checkpoint:
preview, enablement and execution return `Unavailable`. Other feeds
continue normally. Reopen the runtime to replace a registration, not to
retry an ordinary read.

Supply the same local Host audience as the caller, independently verified
Host and owner histories, and the registered owners' actual gates and
notification sources. Use `NotificationDelivery::Host` with the same local
Host and deployment settings key as Settings. The lineage witness must
independently identify and fence that physical Host mount; neither the
Automations mount nor a value read from Host SQL is this proof. Both histories
must belong to the same installation. `Delivery::admin` reuses the held Host
transaction to check the enabled destination for save or preview. Local Admins
may see opaque historical destination references even after removal; the
input owners still check resource references independently. `Delivery::bind`
retains the original grant and the destination configuration fence through
the attempt. No provider call holds a Host database writer or can continue
in a detached task. Only give the API `Runtime::rules()`. Keep supervision,
snapshot and receipt methods private to the release.

Await `Runtime::run(shutdown)` once. Startup catches up from the durable
checkpoints. The three subscriptions forward only wake-ups, not series,
places or jobs. Lag also wakes the worker. A closed subscription retires
its own wait without disabling the others or the periodic fallback.
Shutdown and cancellation drop the pending work rather than detaching it.
If delivery had already started, the committed uncertain marker prevents
resending. Propagate fatal errors to supervision and recheck deployment
custody before restart.

## Admission

Open one owner under [deployment custody](snapshots-v1.md#release-custody-and-deferred-cleanup).
Supply a `Mount` with the installation and timeline IDs and a non-nil
generation for the **actual mounted database**. Observe it under deployment
exclusion before opening. A restart retains that generation; a restore,
replacement or rollback must change it, even when the database bytes are
identical. Never derive it from the owner database, its path or the backup.
Do not make the release handle available to the web adapter. Give it only
`dyn Rules` and a request-scoped `Caller` admitted by Host. The release
implements [Access](../../apps/automations/service/src/ports.rs):

- `custody` supplies the **independently approved** mount and a nonblocking
  guard excluding restore, overlapping deployments and approval changes.
  The approval must survive rollback of every database. Recheck it on
  each call, not just on startup. Do not issue a permit when independent
  evidence is unavailable. Keep a divergent installation quarantined
  outside the restored stores. A provider that cannot detect rollback must
  not run Automations. The fixture supplies this boundary; no release
  witness or installed worker is implied.
- An unapproved mount is rejected before migrations. For an identified
  restore under investigation, authorize only `Admission::Recovery`.
  This permits authorized inspection, read-only preview and receipt
  reconciliation. It cannot save edits, run a worker or send. Only the
  deployment can issue `Live` after reconciling lineage, input coverage and
  action receipts. Neither an empty journal nor a completed scan upgrades
  admission. A stale handle cannot switch to a newly approved mount.
- Supply the [Host permissions port](#background-authorization) and its
  registration. The owner retains the interactive permission hold through
  commit or disclosure, and separately calls `admin` for resource checks.
  Check every historical resource before returning a history page; checking
  only the present rule would expose prior targets. `visible` checks permission
  to see a reference, not whether it can still execute.
- `save` creates with no expected revision, or replaces the exact expected
  revision. Each enable starts at the owner's verified current tail. Resolve
  the exact resource, capability and enabled destination version under holds
  through commit. Store the enabling profile and grant revision, not a proof.
  Disabling needs no working input or notification provider. An edit does not
  migrate an outstanding timer.
- On each worker pass, acquire the per-rule fence before the scoped execution
  lease. Recheck custody under the rule fence and keep it through the
  decision, delivery and result commit. Losing custody stops the sweep
  without writing a rule problem into an unverified database.
  Host verifies the original enabling grant. The release receives a scoped
  `RunHold` and must retain binding, capture and destination fences through the send. A
  replacement never inherits authority. No Automations SQL transaction spans
  a peer call. The trusted adapter must not reenter Automations under a hold.
- Return only normalized observed facts, never arbitrary payloads. Bind the
  one notification port to this rule, caller scope and configured destination
  ID **and revision**. It accepts an action UUID and typed evidence only.
  No template, URL, arbitrary service, switch or start command is accepted.
  Host renders fixed text for an observed job outcome, completed drying
  session or measured reading, without any resource name, identifier,
  reading value, attachment or condition payload. Provider acceptance is
  `Delivered`; known provider non-delivery is `Failed`. A definite refusal
  such as a full Host ledger also records a rule problem. A timeout or
  unverifiable delivery result leaves the attempt `Uncertain`.

## Background authorization

Use [`automation_access_v1::bind`](../../crates/contracts/src/host/automation_access_v1.rs)
once per Automations registration. Give the verifier to
[`LocalAutomationPermissions`](../../host/service/src/identity/automations.rs)
with a dedicated `LocalIdentity` audience and independently verified **Host**
history. Return that port and the matching grant from `Access::permissions`.
This is not the Automations database mount, a Production submitter grant
or a general right to act as an Admin.

For interactive requests Host rechecks the session, exact credential,
expiry and Admin permission under a short database fence. Do not request
another Host writer from the resource adapter under this hold. At save the
owner records only the profile and an opaque equality token scoped to the
Host installation, timeline, profile access version, rule ID and immutable
rule revision. Every edit gets a new revision. Never accept these fields as
authority from a browser. No cookie, passkey, ingress header or permission
hold is stored with a rule.

On restart, rebind the process-local grant. Each enabled rule must obtain
a new background hold before reading its input. A closed browser or expired
login does not invalidate a workshop rule. A missing, suspended or demoted
enabler, a changed grant (even if Admin again), or a rotated Host history
stops that rule as `Revoked`. An Admin must explicitly save a new revision
to start at the then-current tail. Temporary verification failure is
`Unavailable`, not revocation or permission to send. No other profile is
substituted.

Use **one local sign-in Host** for the installation and clone it for every
route and adapter. Its per-profile lock orders a run against People edits,
profile removal and passkey recovery. Check Admin permission **before**
queuing a People edit or removal: a queued writer blocks later runs for
that profile. Wait without reserving SQL, then recheck the original
session and Admin grant in the mutation transaction. Background admission
checks the committed profile under a short SQL
fence, then releases the connection before reading a feed or delivering.
The profile lock remains through the attempt and settlement, so Host can
write a receipt even on SQLite. Do not run overlapping Host processes or
another grant writer outside this registry. Deployment custody must exclude
those writers and rotate history after divergent restore.

Supervisor ingress verifies a person per request, not a durable grant with
revocation exclusion. Do not use the local adapter for ingress or infer a
background grant from the last observed role. Leave rule execution unavailable
where that guarantee cannot be made.

## Reading assignments and capture

Use one [`Readings`](../../apps/automations/service/src/readings.rs) per
registered domain. This adapter is for device assignments, not printer
graph keys, a provider's channel list or the paired dryer journal.

1. Give [`devices_v1::recovery::bind`](../../crates/contracts/src/host/devices_v1/recovery.rs)
   the owning domain and its existing `BindingOwner` callback: Machines'
   power assignments or Filament's `PlaceChannels`. Only register a domain
   with a real, shared edit gate. Every change to resource visibility,
   removal, connection, assignment, provider source or generation (including
   Observations activation) must take its **write** side before changing
   state and retain it through commit or rollback, even after cancellation.
   An unrelated lock or SQL snapshot is not exclusion. If any mutation
   can bypass the gate, leave that adapter unavailable.
2. Bind the returned `HistoryAccess` to
   [`capture::recovery`](../../observations/service/src/capture/recovery.rs)
   on the installation's **one** shared standalone `Recorder`. Supply that
   port, the registered bindings and grant, the gate and independently
   verified Observations `History` to `Readings::new`. Never create another
   sampler for rules. The producer owner must already have registered the
   exact open assignment and `Rule::required_capture(id)` on that series.
   Graph-only registrations and detector requirements for a different rule
   do not qualify. Neither enabling nor replay edits capture settings.
3. In `Access::admin`, bind `Readings::admin` to the current `AdminHold`
   only for that request. Delegate the reading parts of `Admin::inputs` to
   it. Check historical reference visibility and destination permissions
   separately. In `Access::execution`, pass the original `RunHold` to
   `Readings::execution` for a reading trigger and `Readings::condition` for
   an independent test. Never cache an interactive adapter or a grant
   issued during a read. Keep both leases intact in `Execution::inputs`.

Under the Host hold the adapter tries the domain gate without waiting,
then verifies the exact current assignment for the caller. It releases
the short domain SQL lock **before** consulting Observations. A fresh
`Recovery` proof authorizes the binding-visible tail and another authorizes
the page. Acquire the recorder without waiting under Host or domain
holds. The reader retains a lease on the selected series through disclosure,
commit or delivery and settlement, not the recorder mutex. Unrelated
producers can still publish. An incompatible edit or a write to the held
series must release competing locks and retry after the attempt; never
skip a sample or infer continuity from a failed submission.
If an input acknowledgement is lost, the [standalone producer](observations-capture-v1.md#durable-selection)
retries the original receipt. Until then replay reports `Unavailable`;
a read cannot settle a producer write.

The checkpoint pins an opaque capture window in addition to the scope,
installation, timeline and position. Restarting Automations alone or
editing unrelated policy preserves it. Re-registering even the same
series replaces it: the new sampler cannot prove that an earlier window
didn't skip readings. A checkpoint without that proof stops only its
reading rule. `CaptureDisabled` and `Insufficient` explain the current
policy; interruption, an expired checkpoint (`ReplayError::Expired`)
or lost continuity become `Gap`. A fresh revision needs a verified
boundary; it cannot bridge an earlier durable coverage gap. `Missing`
denotes a changed or absent assignment or dependency, `Revoked` a
permission refusal, and only `Unavailable` permits automatic retry.

Run `MACHINES_TEST_ENGINE=sqlite cargo test --locked -p prism3d --test automation_readings`
and repeat with `MACHINES_TEST_ENGINE=postgres`. The
[reading test](../../crates/prism3d/tests/automation_readings.rs) uses real
local Host authorization, Filament assignments, Observations and Automations,
with fixture edit exclusion, custody, synthetic readings and fake delivery.
It does not register installed writers or enable a provider.

## One trigger and an independent reading

`Rule::condition` can add one `ReadingCondition` to a job, session or
reading trigger. Select the exact resource, immutable binding, metric and
finite `above` value. Printers supply power or energy; a Filament place
must support the selected climate or meter assignment. A reading trigger
cannot reuse its own binding as an independent test. Register
`Rule::required_capture(id)` on **each** selected series. The product must
include both domains, and the release's `References::visible` must check
both historical inputs and the destination on each saved revision it returns.
Live access always requires both owner leases, even for the same domain.

For example, select `DryingCompleted` for a dryer and `HumidityPercent`
for a shelf with `above: 30.0`. Only a recorded completion can fire the
rule. T is the session's recorded end, never the time of recording, preview,
restart or delivery. For other triggers use the original job or sample time.
After the trigger qualifies, use the [detector lookup](observations-measurements-v1.md#ordered-recovery)
once at T. Choose by observation time, breaking ties by latest commit.
The latest input at or before T must be measured, at most 60 seconds old
at T (inclusive) and strictly above the threshold. An estimate, outage,
missing or stale value cannot pass. Do not search backwards for a better
value. A verified sample from before enablement can still answer a **new**
trigger if the same full-detail registration covers it. A sample from a
previous registration cannot prove continuity. If the current registration
covers the whole minute but has no candidate, record `Missing` and continue;
an older registration's predecessor cannot block that decision. Retained
triggers do not run on enablement.

`Evaluation::condition` records the result and normalized sample identity,
time and measured value when available. `Missing` means no candidate;
`Unavailable` here means an explicit outage sample, not an owner outage.
No result means no test was configured or the trigger did not qualify.
The trigger checkpoint, condition history/window and verified tail, decision,
evidence and any uncertain action commit together. Preview uses the same
plan on a disposable copy. A transient owner failure retries from the last
commit; a broken checkpoint stops the rule for review. Neither later
arrivals nor corrections reopen a committed decision. A sustained trigger
tests once per qualifying interval, even when the gate fails.

An Automations restart can resume a pending trigger while the original
Recorder registration survives. Rebuilding the Recorder, even for an
identical binding, loses its in-memory proof of uninterrupted full capture.
A different window stops the revision with `Problem::Gap` before advancing
the trigger. The stop survives subsequent restarts. An Admin can inspect
the rule, problem and previously committed history, **not** a run for the
unprocessed event. Review the source owner's records before re-enabling:
explicit re-enable starts at the then-current trigger tail and does not
recover those unprocessed events. No replacement sample authorizes a resend.

## Execution and recovery

Subscribe before starting `run`. The release owns its future and a coalescing
watch channel. Keep authorized source subscriptions at the binding owner,
cancel them on changes, and forward only wake-ups. Startup, hints, pending
deadlines and a two-second periodic fallback all run the same sweep. A
disconnected hint source does not prevent recovery. Stop and supervise a
failed store, not a replacement database.

- [Machines](module-contracts.md#machines-terminal-jobs-v1) supplies scoped,
  terminal job outcomes; [Filament](filament-owner-v1.md#recorded-dryer-completions) supplies recorded
  completed sessions. They supply contiguous commit order and one exact
  stream identity and generation, with revision one for the original fact.
  A later revision records a correction, not a new notification. Neither
  Projects' print grant nor a Filament inventory read authorizes this feed.
  The [drying test](../../crates/prism3d/tests/automation_drying.rs) runs
  the real Filament, Host and rule owners with fake delivery.
- A reading rule selects a domain resource, immutable binding revision and
  compatible metric. Require `EveryReading` eligibility from capture v1 and
  a new owner-issued `Recovery` grant for each
  [measurement read](observations-measurements-v1.md#ordered-recovery).
  Preserve the series, generation, interval, binding, history and checkpoint.
  Never switch on capture, read graph points or interpret a drying session.
- Evaluate at most 64 unreduced inputs or one domain event per rule per
  sweep. Require strictly increasing measured timestamps, at most 60 seconds
  apart. A threshold is strictly above its configured value for up to a day.
  Only a fresh sample at the verified tail can notify; earlier samples can
  establish or interrupt continuity. Without a threshold, a reading trigger
  uses the newest fresh measurement. Missing, estimated, late and future
  samples cannot substitute for zero. A sustained condition fires once,
  until interrupted or false. A transient unavailable owner may recover
  from the checkpoint. Other failures require a new authorized revision.
- `preview` evaluates the next page of a saved enabled revision under the
  current Admin's own access. A caught-up rule has no pending inputs. No
  preview saves a run, writes a receipt, advances a timer or sends.
- One transaction persists the rule progress token, checkpoint, receipts,
  recent explanations, deadline and any uncertain action marker. Only the
  task that committed a **new** marker can send. Record the result separately;
  interruption before or during I/O leaves uncertainty, not permission to
  retry. Four checks can run concurrently. Read and send budgets are five
  seconds each. Admission, waiting for a save fence, revalidation and input
  reads share one deadline. Reject a late result before dispatching the
  commit; never race an in-flight commit against that timer. The rule limit
  is 64; the last 64 decisions per rule remain visible.

## Journal limits

Schema 3 fences the new rule, checkpoint and run documents on both engines.
An older SQLx migrator refuses the unknown version rather than ignoring
the gate and delivering unconditionally. Absent optional fields in existing
documents mean no independent test. The upgrade does not rewrite settled
evidence, timers or unresolved attempts.

Schema 2 pins each uncertain attempt to the revision that created it,
including markers written before migration. Reclamation runs in the same
transaction as the relevant change, under the same progress token.

- Keep up to 64 unresolved attempts **per rule**, across edits. The workshop
  also has 4,096 slots (the original 64 rules × 64 attempts), including
  private markers for deleted automations. Reserve under the journal's
  writer lock before sending. If two rules compete for the last slot,
  the loser rolls back its progress and stops with `JournalFull`. Never
  evict an uncertain attempt to free space. Keep settled actions while their
  runs remain visible. Saving a revision also removes settled actions
  outside this window from older databases, even on disable. Retain the
  new revision and those needed by visible runs or unresolved attempts.
  Cut links to discarded revisions; this is not a permanent audit log.
- Keep every distinct job or session ID and its highest revision for that
  enablement, even outside the display window. Allow up to 32,768 IDs per
  revision. A duplicate or correction to a known ID needs no new slot.
  The next enabled revision starts at the then-current tail; replacing a
  revision retires its deduplication receipts, not any unresolved attempt.
- For [ordered readings](observations-measurements-v1.md#ordered-recovery),
  the exact scoped checkpoint covers the committed prefix. Keep explicit
  IDs for up to 64 recent decisions in the current revision. This relies
  on Observations never assigning a second position to an observation in
  that history. A feed that cannot guarantee this must not use this path.
- `JournalFull` stops just the affected rule before committing the input or
  sending. An authorized preview can still inspect the next page, including
  the blocked input. It does not reserve space or clear the problem. Review
  the gap before explicitly enabling another revision at the current tail.
  Disabling is still possible. Re-enabling does not bypass a full attempt
  journal. Legacy excess is not permission to discard unresolved evidence.
  This is the Automations journal limit, checked before a new action marker.
  A separate Host ledger refusal stops the rule with the same bounded problem
  after the input and action marker are durable. It settles that action as
  known not sent and never replays the input.

## Checking uncertain actions

With workers stopped and exclusive custody, use the release handle's
[`reconcile_receipts`](../../crates/prism3d/src/automations.rs).
It uses the separate read-only Host `Receipts` adapter registered at open.
Start at `None`, follow `next`
until absent and count unresolved attempts **across all pages**. Each page
checks at most 16 attempts, with five seconds per lookup. A Host refusal
or timeout counts as unresolved and appears in `lookup_errors` with the
action ID and reason. Continue the scan so another rule can recover; start
again at `None` to revisit unresolved attempts. An owner error or interruption
stops the scan; restart it from `None`. Each definitive result commits
separately with its matching explanation if still visible. Neither a missing
receipt nor `Uncertain` settles an attempt. No lookup sends a notification,
advances an input checkpoint, clears a problem or arms a rule.

Host must independently verify its history and the Automations audience
and match the original action, destination ID and revision, even after a
destination change or removal. Do not grant this operation to the editor.
It cannot detect sends **after** an older snapshot whose markers are absent
from the recovered database. Even a complete scan with no unresolved actions
is not evidence of a safe restart.

## Snapshot participation and remaining work

[`snapshot_owner_v2`](../../crates/contracts/src/snapshot_owner_v2.rs)
names Automations directly alongside original owner roles. Its private
grants cover the role, namespace, key and action, including the exact image
for a read. Use only under the [deployment custody and writer fence](snapshots-v1.md#release-custody-and-deferred-cleanup).
One image includes the full owner database, even with zero rules, and no
managed objects. Inventory checks the captured history; the shared exporter
checks schema, tables and content. The fixture recovers an online SQLite
backup and a PostgreSQL export under the original history, and refuses
both under a rotated timeline.

**Not an installation handoff.** The frozen v1 roster cannot represent
Automations. Before activation, version the complete roster, manifest,
pin and Host coordination path. Require the owner once in Printers,
Filament and Workshop, never standalone Projects. Never publish a subset
as ready. Exclude writers across the entire cut. Matching IDs alone do not
detect rollback: after a restore, keep workers stopped until independent
evidence establishes lineage and input coverage, and reconcile pending
actions with current Host receipts. Preserve unresolved attempts for review.

The [#601](https://github.com/prism3d-app/prism3d/issues/601) owner tests
use fixture grants, feeds and delivery receipts. The
[release test](../../crates/prism3d/tests/workshop_permissions/automations.rs)
connects the real local Host and rule owner with fake jobs and delivery.
The [job test](../../crates/prism3d/tests/automation_jobs.rs) distinguishes
a registered offline observer from an incomplete handoff. The
[combined release tests](../../crates/prism3d/tests/automation_readings/combined.rs)
run all three inputs through one owner with fake delivery. Run
the [condition cases](../../crates/prism3d/tests/automation_readings/conditions.rs)
as part of the same suites:
`cargo test --locked -p prism3d --test automation_readings --test automation_jobs --test automation_drying --test automation_recovery`
with `MACHINES_TEST_ENGINE=sqlite` and again with `MACHINES_TEST_ENGINE=postgres`.
The [shared delivery release tests](../../crates/prism3d/tests/automation_readings/delivery.rs)
exercise the Host Settings, notification and receipt adapters against loopback ntfy.
Standalone Filament does not need Machines or Home Assistant to send.
Installed combinations, coordinated registration and external recovery still need
[#478](https://github.com/prism3d-app/prism3d/issues/478).
See the [#604 verification and installed handoff](devices-automations-verification.md)
for the joined provider, dryer and notification scenarios and their limits.

## Editor boundary

The [Automations publication](../../apps/automations/web/manifest.json) owns
`/automations`. Only set `editor` on `automations-page` when the release has
registered the editor. Without it the page reports unavailability and makes
no API request. Publication, activation and Admin admission are separate.
The isolated browser document sets the attribute for the contract fixture
only. No installed release mounts this adapter yet.

For a registered release, admit a bounded same-origin JSON POST at
`/api/automations/editor` through Host. Supply the request-local verified
`Caller`, `Runtime::rules()` and a trusted `Catalog` to
[`respond`](../../apps/automations/service/src/editor.rs). Use the
[editor messages](../../crates/contracts/src/automations_v1/editor.rs);
the browser [checks replies](../../apps/automations/web/src/contract.ts).
Never accept an actor, evidence or a notification address from the client.
The catalog supplies only the current Admin's installed capabilities,
including exact binding and destination revisions and safe display names.
An omitted domain is absent, not an offline device. Mark unavailable
choices explicitly. Retain resource edit exclusion in `Admin::visible`
through commit and disclosure. A catalog entry is never proof of access.

- `List` returns editable entries and choices. A denied reference hides
  that automation, not the rest of the workshop. Host admission, catalog
  failure and outages are not per-resource filters. `History` independently
  rechecks both current and historical references and returns at most 64
  recent explanations across the workshop. A restricted explanation
  carries no name, time, result or payload. A denied Admin sees no list.
- `Validate`, `Preview` and `Save` repeat the same checks on a disabled
  draft. Keep its ID stable across these operations. `Validate` and
  `Preview` can inspect an admitted recovery mount without authorizing a
  write or starting the worker. Validation does not
  imply live capture. Preview uses the backend evaluator on the latest
  committed event or up to one page of registered observations, without
  changing any stored checkpoint, deadline, receipt or decision. Only the
  disposable cursor starts no earlier than the verified retention floor;
  an expired worker cursor still fails. Preview cannot infer continuity
  before the page. A reading-dependent draft with valid
  references but missing live input returns `PreviewUnavailable`, not
  a predicted skip. An absent sample at the trigger time after successful
  admission is a separate, evaluated result.
- Saving never registers a detector. The release must arrange explicit
  producer registration for the saved ID before enablement. `SetMode`
  uses only the stored revision. Enablement checks live inputs, destination
  and capture again and begins at the current tail. Disabling preserves
  history. All edits check the expected revision, not the display name.
- `Delete` uses the same edit and worker fence. Schema 4 removes the
  automation and its history, including timers and settled actions, in one
  token-checked commit. Only unresolved private actions can pin a disabled
  parent and their original revisions. That parent has no name or history,
  does not occupy an active slot and cannot be edited, inspected or run.
  Settling the final receipt reclaims it without sending. A separate
  UUID-only retirement ledger survives snapshot recovery. It keeps no name,
  configuration, history or evidence. Reject the retired ID on preview and
  creation, including a direct `Rules::save`, even if a producer still has
  a detector registration for that ID.

Run `bun run --cwd apps/automations/web build`, then
`(cd e2e && PRISM3D_BROWSER_APP=automations bunx playwright test -c apps.config.ts)`
for the [isolated app](../../e2e/apps/automations/editor.browser.ts).
The [service tests](../../apps/automations/service/tests/runtime/editor.rs)
exercise the adapter and journals. The [registration test](../../crates/prism3d/tests/automation_readings/editor.rs)
uses the real recorder, Host and binding, not a browser-supplied eligibility
verdict. Run it with both engines as part of `automation_readings`.
