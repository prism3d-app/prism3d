# Device capabilities v1

[`host::devices_v1`](../../crates/contracts/src/host/devices_v1.rs) implements
the shared boundary in [ADR 0011](../adr/0011-settings.md#device-providers).
The contract does not install a device server or event router. The Workshop
uses the [Home Assistant adapter](#home-assistant) for [Machines power](#machines-power).
Filament still owns its separate place bindings and projection.
Apply the [version and authority rules](module-contracts.md#version-and-authority).

For other sources, see [Tasmota over HTTP](tasmota.md),
[MQTT telemetry](mqtt.md), [Matter](matter.md), [ESPHome native API](esphome.md) and
[HomeKit climate sensors](homekit.md).
None of these providers needs Home Assistant Core.

## Wiring and identity

The release registers each permitted domain and Host connection once.
Use `bind_devices` for an independent `Authority` and `Provider` (such as
`LocalIdentity` and Tasmota). Use `bind_device_host` when the two share a
database transaction, as for local Home Assistant. Give the domain only
`Devices` and its matching `DeviceGrant`. Only this port gets the
owner's `BindingOwner` callback; it passes the Host decision from the current
permission fence, never a profile or role from a request body. Do not expose
the callback, raw provider or source hold as an app API.

The bundle can share one provider between Machines and Filament. Standalone
Filament uses its own registration without Machines. Supervisor ingress still
verifies the person independently of device health. A healthy unconfigured
connection makes no external requests and discovery returns `Ok(None)`. An
empty catalog means configured but no choices. Never treat a failed provider
as absent, open access, or a reason to try a different source.

| Identity | Meaning |
| --- | --- |
| `Endpoint` | Host source ID, device namespace generation, stable device ID, capability and channel ID. Never infer identity from names, addresses or discovery order. Another provider's candidate stays separate. |
| `Target` | That endpoint plus the exact Host configuration revision. Rotation invalidates old discovery, samples and command targets, not the saved endpoint. Reconnect does not rotate the namespace. |
| `Assignment` | The owner's resource, endpoint, unique binding revision and observation-time interval `[from, until)`. Only an open interval can serve live state. |

The adapter maps private protocol identifiers to stable opaque IDs. Bound
discovery before building the catalog. Coalesce only proven retransmissions.
`Catalog::new` rejects duplicate candidates for one identity. Refuse ambiguous
or lost ownership even if a previous catalog had a unique match. Never reuse
an endpoint for replacement equipment. Change device identity or retire the
generation if continuity is uncertain. Changing the Home Assistant address
always changes source ID, even on switching back.

## Who checks what

1. **Discovery.** Host checks the original `Caller` for `Administer` before
   probing and again after the wait. Only Admins configure, pair, revoke,
   discover and edit. Discovery is neither a hold nor permission to operate.
2. **Edit.** Submit `BindingEdit` with the reviewed target and expected
   binding revision (`None` for creation). After outside I/O, `hold_edit`
   acquires the Admin and authoritative source/registry fences and compares
   the whole selection. Then the domain locks the resource and role, checks
   its local policy (including dedicated outlets and dryer eligibility) and
   calls `EditHold::transition` on that locked row. Use the owner's effective
   instant and a never-reused revision. Commit both interval changes together,
   even for the same meter. A detach with an expected revision and no selection
   closes a dormant binding without contacting its old provider.
3. **Read.** `current` requires `ViewWorkshop` and owner visibility, including
   for an open Guest. Resolve only the authorized role, drop the preliminary
   owner guard, acquire the source fence and recheck the exact owner row and
   visibility. Discard readings from old configurations or other channels.
   No sample in the current interval is `None`, not a predecessor reading.
   A stale answer is for display, never proof of continuity.
4. **Control.** Only an explicit Machines `set_switch` can produce a
   `SwitchCommand`. Require current Admin authority, an unchanged binding,
   exclusive assignment, a fresh available switch report and the exact
   reviewed target. A meter never qualifies. The adapter rechecks device
   ownership, target, deadlines and authenticated connection immediately
   before one bounded on/off handoff. Keep all guards through acknowledgement.
   A possible send with no answer is `Uncertain`, never a retryable refusal.
   Reconcile by fresh state. Neither acknowledgement nor replay, reconnect,
   timers, capture settings or rule evaluation can change the observed state
   or authorize a send.

`Authority::hold` must verify and exclude changes to the original grant,
not wrap a previous `Identity::authorize` result. Use the same source fence
as configuration writers, including the existing [reverse checks on removal
and replacement](host-configuration-v1.md#home-assistant-forward-source-and-reverse-binding-checks).
Hold through definitive commit or rollback, even if the request disappears.
Bound waits and keep the operation alive while work may still commit or send.
For a bounded switch handoff that can outlive the request, consume
`SwitchCommand::into_fenced_parts()` and move its opaque guard into the
operation alongside the source hold. The original `into_parts()` is only
sufficient when the caller already owns the whole operation to completion.
Fail closed on expiry, outage, or a writer outside the fence. After divergent
restore reconcile authority, bindings and timelines before resuming; never
adopt an old target or restore command authority.

## Measurements

### Power refresh

[`PowerRefresh`](../../host/service/src/power.rs) is the release-owned
publisher for one connection. Pass the configured `LocalHomeAssistant` or
`Tasmota` by value to `home_assistant` or `tasmota`. Keep the returned shared
adapter for other consumers and configuration changes. Use the refresh
owner’s `machines` method as the `PowerDevices::new` registration callback.
This keeps live reads, control and publication on the same registry.

After Observations activates a generation, call `capture` for each selected
power or energy endpoint with its writer factory. Repeated selections share
one grant and one writer. With no selection the worker still updates live
slots. Only the trusted release can select series. Selection is not a grant
to read history, and a switch cannot be selected for publication.

For ordered Filament inputs, register
[`capture_dryers`](observations-dryer-inputs-v1.md#paired-refresh) on that same
owner. The snapshot and source checks, paired backlog and shutdown status
are independent of graph capture. Never derive a pair from `Devices::current`.

Core discovery and switch verification can also interrupt known meters.
Only a publisher poll takes those prior outages, ahead of its graph samples.
The adapter retains up to 1,024 unpublished meter outages and the refresh
reports overflow in `Refresh::outages_lost`. Reconcile any lost coverage.
An intervening power outage without the original assignment snapshot or a
buffer overflow signals a paired gap, never a join with the next counter.

`start` consumes the refresh owner and polls immediately, then every 30
seconds for Core or five seconds for a direct plug. Notify `changed` after
a configuration commit or reconnect. Hints coalesce, and polls never overlap.
The latest `reports()` value distinguishes an unconfigured source from a
failed probe. A poll collects writes that finished during provider I/O before
dispatching queued inputs. Its report can show both a receipt in `writes`
and the next attempt in `pending` for the same channel. Health does not wait
for those writes to finish. A pending write retains its source
revision, not the live slot lock. Core polls and publishers can share an
active configuration transaction for the exact same version, never a caller’s
permission transaction. Tasmota holds a shared lock against replacement.

An outage can commit even when a probe fails. A transient source or writer
failure keeps the input at the front of that channel’s queue. The next poll
retries it with the original identity, timestamp and target before recording
recovery. Recheck the source and generation on every attempt. Never retry
switch commands. An unchanged, already accepted Core report is not resubmitted.
Observations remains responsible for durable deduplication.

Each queue holds up to 64 inputs in memory, including any in-flight write.
At capacity, retain the head, the earliest intervening outage and the newest
report rather than claiming continuous availability. This can lose intermediate
readings; it is not a durable journal across process restarts.

Before rotating credentials, removing capture or replacing the worker, await
`shutdown` and inspect `PowerRefresh::unresolved()` on the returned owner.
Shutdown waits for commits but cannot turn a refusal into acceptance. Where
safe, restart the same owner under the original revision to retry transient
failures. Never relabel queued observations with a new revision. A non-retryable
refusal (including a retired target) blocks that channel’s history, not live
polling. Before resuming capture, reconcile the unpublished observations
returned by `stop_capture` and account for any gap. Do not silently drop them.

On SQLite, the source reservation occupies the Host writer until the history
submission returns. A separate Machines request must still obtain its own
permission transaction and fails closed if it cannot do so within five seconds.
The [real writer contention test](../../crates/prism3d/tests/home_assistant/device_power/contention.rs)
overlaps two submissions against a locked SQLite Observations database.
The source reservation outlasts both the five-second Machines admission
window and the Host Settings writer timeout. View, edit and reconfiguration
fail closed. After release, the owner can commit both original inputs and
all three operations recover. **Installed power capture stays off** until
this bound can be met. Do not cancel a possibly committing submission or
share caller authority to meet it. Never run alongside legacy monitoring.

### Recording and access

Normalize once: Celsius, relative humidity on 0–100%, watts or cumulative kWh.
`Sample` checks unit and range and preserves observation ID, time, quality and
optional target. The exclusive freshness deadline belongs to the observation,
not the read. `Current` is one live slot per target. Keep the outage on
disconnect and until a newer report arrives. Outages win timestamp ties;
unavailable is neither zero nor off. Start a new slot on configuration change.

For each selected measurement, the trusted publisher calls `publish` **once**,
not once per assignment. `Endpoint::series` uses the Host source UUID in the
Observations namespace. Never include credential revision, role or binding
in that key. Use one release-assigned `ProducerGrant` and `MeasurementWriter`
per series. `publish` holds the source version through submission. Observations
separately [fences the active generation and deduplicates](observations-measurements-v1.md#submission).
Retire old producers before enabling replacements. A delayed distinct input
can still be recorded without overwriting the live slot. Preserve outage
evidence; do not synthesize a reading from silence. Switch state has no series.

Only the resource owner can issue history or recovery grants, after current
permission checks. Narrow `Assignment::scope()` to authorized intervals.
Never infer predecessor access or detector authority from graph access.
[Paired dryer evidence](observations-dryer-inputs-v1.md) still requires the
separate assignment intersection and publication hold. Observations owns
history and recovery. [Notifications](../adr/0010-running-services.md#events-between-apps)
are only wake-ups after commit.

## Home Assistant

Release wiring shares one [`HomeAssistantDevices`](../../crates/home-assistant/src/provider.rs)
per installation. For local device access, call
[`LocalIdentity::home_assistant_devices`](../../host/service/src/identity/devices.rs)
once with the source generation. Register the resulting `LocalHomeAssistant`
with `bind_device_host`. Use its `provider()` for refresh and publication.
Without a saved connection, discovery and refresh return `Ok(None)`
without opening a socket. For the App, use `supervisor` with Host's existing
`Ingress`. Only the provisioned `supervisor` source and fixed Core proxy
qualify. This socket never admits a user. Keep verifying ingress on the
request path, even during device outages.

The Host refresh owner calls `refresh` on startup, after configuration
changes and on the existing sensor cadence (every 30 seconds, with change
hints and reconnects). A hold does no discovery. It takes the same source
fence as configuration writers, then locks the local registry. A rotated
configuration needs a new discovery or refresh; a report already seen under
the old credential cannot populate the new slot. Repeated Core `last_reported`
times do not extend the 90-second freshness window. This includes an
on-change-only plug: an old state remains visible as stale but cannot
authorize control until Core reports again. Keep the generation
stable across refreshes, restart and credential rotation. Retire the old
registration and issue a new generation before resuming after an uncertain
restore or in-place replacement. Core cannot prove continuity of cloned
registries.

Use the device and entry UUIDs from `config/entity_registry/list`, not the
mutable `entity_id` or the display-only registry. A state must join exactly
one enabled registration on both sides of the read. Switch verification
repeats this on the authenticated command socket. Core offers no conditional
registry-and-send primitive: the last registry read narrows but cannot
eliminate a simultaneous external edit. The adapter transfers the permission,
source and assignment guards together to the bounded handoff. A cancelled
request cannot release those guards mid-command. After a possible send with
no receipt delivered to the caller, require a newer report, not a replay.

**Binding transition.** [Filament #592](https://github.com/prism3d-app/prism3d/issues/592)
and [Machines #593](https://github.com/prism3d-app/prism3d/issues/593) own
cutover, including permission and owner guards. Do not start a second
monitor or rebind legacy entity names. Keep existing settings, projection,
reverse checks and outlet controls until each owner can close its old
assignment and commit an explicitly reviewed new target. If identity cannot
be proved, leave the old binding dormant for Admin detach and rediscovery.
Do not run both control paths or publish double samples during the switch.

Run `cargo test --locked -p prism3d-home-assistant provider::` with
`HOST_TEST_ENGINE=sqlite` and `HOST_TEST_ENGINE=postgres`. These tests use
the production Host store and a loopback Core, not a workshop.

## Filament place monitoring

[`PlaceDevices::local`](../../apps/filament/service/src/place_climate/devices.rs)
is the in-process human boundary for Workshop and standalone Filament.
Register `ResourceOwner::Filament` and the supplied `PlaceChannels` callback
with `bind_device_host` for `LocalHomeAssistant`, or `bind_devices` for
`LocalIdentity` and an independent provider. Supply the original caller
from that same Host audience. Do not register a second refresh loop.

- `current` takes a place and role, never a provider name or arbitrary
  target. It checks visibility even for an empty role, releases the lookup
  guards and asks `Devices` to recheck the exact assignment under the source
  fence. An admitted Guest can monitor. `Unbound` means no assignment;
  `Waiting` means no sample in this interval. An observation carries its
  time, unit and freshness. An outage is unavailable, not zero. A changed
  source or binding, lost permission or failed dependency returns an error.
- Only an Admin may `discover`, inspect `assignment` or `edit`. Use the
  original binding revision and exact discovered target. Detach a dormant
  assignment by revision without discovery. Reopening even the same target
  starts a new interval. Disable the detector before changing either meter;
  both must share a source generation. After a lost reply, read back the
  assignment before editing again. Host refuses removal with HTTP 409
  `home_assistant_climate_bound` while any current place assignment still
  references that source, even offline. No place operation controls equipment.

This is not the [installed handoff](observations-dryer-inputs-v1.md#filament-owner-integration).
The current [Supervisor ingress](workshop-permissions.md#home-assistant-app)
can verify an active account but cannot hold its grant against external
revocation through disclosure or commit. Local registration in that mode
returns `Unavailable`, even for a healthy Core. A future ingress registration
needs a real permission fence, not local fallback or a second role check.
Existing ingress routes and background publisher grants are unchanged.

Run `cargo test --locked -p filament-service --test locations place_devices::`
and `cargo test --locked -p filament-service --test application ingress::climate::`
with `FILAMENT_TEST_ENGINE=sqlite` and `FILAMENT_TEST_ENGINE=postgres`.

## Machines power

[`PowerDevices`](../../apps/printers/service/src/power.rs) is the in-process
Machines consumer, not a second installed monitor or HTTP route. At release
composition, give `PowerDevices::new` the Machines pool and a registration
callback. That callback passes `ResourceOwner::Machines` and the supplied
`bindings` to the [appropriate registration](#wiring-and-identity). Saved keys
and history use the same audience as live reads through `Devices::hold_view`,
without requiring a reachable provider. An installation without
external power needs none of these ports. Never try a second provider on error.

- An Admin selects power, cumulative energy or a switch independently. `edit`
  compares the expected revision and stores both sides of the transition in
  Machines schema 7. Use `key` after restart, then `current` with that exact
  key. A missing switch role is not a control. A printer connection change
  invalidates live access and history; the dormant key remains detachable.
- Only an explicit Admin confirmation calls `set_switch`, supplying the key,
  exact displayed target and absolute state. The PostgreSQL printer and
  assignment locks or SQLite writer reservation survive the bounded provider
  handoff, including cancellation after send. An open switch assignment is
  unique by endpoint. No grant comes from a reading or graph.
- Attach the Machines issuer and registered Observations reader with
  `with_history`. `history` authorizes the current interval only and checks
  access and assignment again after the read. Capture is independent. The
  trusted publisher, not this consumer, submits each selected input once.

**Installed Workshop.** The [release](../../crates/prism3d/src/printer_power.rs)
mounts the capability handlers instead of the entity-name handlers at the
existing Settings and card paths. One refresh owner starts on the first
reviewed link and stops on the last detach. Card requests read live slots;
they do not poll Core. Reconcile saved assignments at startup and after
missed change hints. The configuration writer waits for a drain **before**
reserving the Host writer. Restart only after commit or rollback and only
if there are no unresolved inputs. A failed drain refuses the change and
stops the server with an error so deployment supervision can recover it.
An ordinary provider outage does not stop the server.

Before returning a fleet snapshot, `hold_snapshot` validates the displayed
targets against one current catalog under the viewer's permission fence.
Keep both guards through the final Machines link check. If a token rotates
between reads, reject the response rather than mixing revisions. An empty
or entirely unavailable snapshot needs only the permission fence.
The initial generation derives from the
persistent source UUID; never reuse it after uncertain restore.

The Admin picker uses `GET /api/settings/home-assistant/power/devices`.
The opaque `source_id` represents source, generation and configuration
revision. Device and channel UUIDs come from the full registry. The display
label stored by Machines migration 9 is not identity. `hold_edits` verifies
all selected roles against one catalog under one Admin transaction. Compare
every slot, including omitted roles, and commit all changes or none.
The card's command revision combines the immutable switch assignment
revision with the credential revision of the displayed report. Neither the
Settings revision nor an old card can switch a newly linked outlet.

Legacy links are visible only for removal. While any remains, no capability
binding can open, and vice versa. Both stores participate in Host's reverse
check. Never translate entity names. Other providers can register the same
Machines port; direct-device enrollment belongs to
[#600](https://github.com/prism3d-app/prism3d/issues/600).

`LocalIdentity` locks the session's profile and exact credential, requiring
more than one minute of validity for the bounded operation. An explicit Guest
can only view, under the locked open-workshop policy. Discovery releases
these locks during the probe and reacquires them before returning. For a
bound operation `LocalHomeAssistant` transfers the same transaction into
the source hold. This locks the source row on PostgreSQL and avoids taking
SQLite's writer reservation twice. Detach retains the permission transaction
without consulting the source. Never pair a manual `HomeAssistantDevices`
and `LocalIdentity` as independent fences.

Run `cargo test --locked -p prism3d --test home_assistant device_power::`
with `MACHINES_TEST_ENGINE=sqlite` and `MACHINES_TEST_ENGINE=postgres`.
These cases use disposable Machines stores, SQLite and PostgreSQL Host
session and source fences, a loopback Core and the SQLite Observations owner.

## Settings handoff for #604 and #478

The [browser projection](../../shared/web/src/devices/contracts.ts) is an
opt-in `SettingsContext.devices` input, not an HTTP API. It is **not
registered in any release**. The Workshop, standalone and ingress releases
keep their existing Home Assistant cards and permissions. Only local Core
setup in the new screen uses the existing Host settings request. Devices
sends `create_only: true` and a new token in the PUT body. Unlike General's
explicit replacement, this can only insert into an empty slot; Host returns
409 `home_assistant_connection_changed` if another Admin wins. Supervisor
never offers that form. Tests supply the other operations in the isolated
document, not in a released frontend. The browser never talks to a device.

The shared picker accepts one exact source, generation and configuration
revision per discovery. A possible duplicate is a hint to compare, not a
second target: choosing another connection requires fresh discovery there.
`filament-device-links` and `printers-device-links` are separate manifest
contributions. They receive normalized readings and supply only their own
destinations and compatible roles. A creation expects an empty slot; a
replacement or removal submits the original binding revision. No command
operation exists on the port.

### Before registering a release

These are missing server operations, not work that running an acceptance test
will perform:

- Supply authenticated Host enrollment, connection health and discovery
  projections. Enforce provider-specific requirements including protected
  credentials, pending pairing, exact sensor review before activating ESPHome,
  durable identity and quarantine, reverse checks, and explicit reconciliation
  of unknown outcomes. Never put secrets, private protocol IDs or saved
  enrollment records in an answer. Validate and decode each response at its
  adapter. Supply only supported providers. Do not start a parallel monitor.
- Mount authorized domain operations for inventory, a reviewed role edit
  and grouped removal. `PlaceDevices::edit` and `PowerDevices::edit` each edit
  one role. `detachGroup` requires a single owner transaction comparing **all**
  displayed revisions for the same resource; leave it absent without that
  support. Machines has a grouped stage for the existing Home Assistant form,
  which compares **every** slot. Do not reuse its whole-printer delete for a
  subset. Never send sequential deletes, silently drop an unselected role or
  translate an old entity name into a device identity.
- Keep the ingress registration absent until a real authority fence exists
  (see [Filament place monitoring](#filament-place-monitoring)). Preserve the
  exact session and grant, including across discovery waits, commit and
  cancellation. Neither a browser role nor a healthy Core is sufficient.

### Reproduce without a workshop

Install the [isolated browser prerequisites](ci.md#temporary-local-only-e2e).
Run `bun run test:elements` and `bun run test:release`, then:

```sh
bun run --cwd apps/settings/web build
(cd e2e && PRISM3D_BROWSER_APP=settings bunx playwright test -c apps.config.ts devices.browser.ts --workers=1)
(cd e2e && bunx playwright test -c contracts.config.ts --project='filament-settings-*' --project='printers-settings-*' --grep Devices --workers=1)
```

1. Start empty. Test and save Bench meter (Tasmota), find Power (62 W),
   choose Sunlu dryer and review. Repeat from empty with the fake Core and
   Home Assistant outlet. Neither meter offers a switch. For #604 use the
   paired inputs and restart cases above to compare real interval history.
2. Pair Shelf sensor (HomeKit), select humidity (39%) and Dry storage shelf.
   Check that no power link changes. Exercise a pairing conflict, an
   unavailable Core under Supervisor, and an expired Admin grant.
3. Replace only dryer power, then repeat after another Admin changes the
   revision. Check both labels, no replay and no automatic failover. Open
   Remove link on each dryer source, Spool shelf and Atlas. Cancel or press
   Escape; check the assignment and focused Remove link. Change the second
   revision of a two-reading removal before confirming; neither should close.
4. Review Atlas power and energy separately from the dedicated switch.
   Exercise a conflicting assignment. No step sends a switch command.

These are software scenarios, not installed evidence. After registration,
repeat with disposable providers and owner stores across the supported
release profiles for [#604](https://github.com/prism3d-app/prism3d/issues/604)
and installed [#478](https://github.com/prism3d-app/prism3d/issues/478).

## Running the same cases against an adapter

Run `cargo test --locked -p prism3d-contracts --test devices_v1`. The
[stand-in](../../crates/contracts/tests/devices_v1/adapter.rs) needs no
network, database, Home Assistant, telemetry collector or hardware.

In a provider crate under `crates/`, an integration test can import the
[async cases](../../crates/contracts/tests/devices_v1/conformance.rs) directly:

```rust
#[path = "../../contracts/tests/devices_v1/conformance.rs"]
pub mod conformance;
```

Use a fresh `Fixture` per case. Forward `Provider` calls to the adapter under
test. Drive `event` at the simulated peer or configuration writer, wait for
processing, and read `sent` from the peer. Seed the opaque IDs in `target`
and use the fixture clock in `at` (UTC seconds). Do not return the expected
answers from a substitute adapter.

- `access` takes a single sensor, its kind and independently expected evidence.
  For the meter cases start at 42 W measured at second 20, no switch.
  Run `meter_only`, `ambiguous_discovery`, `replacement` and `reconnect`.
  Duplicate discovery supplies two unresolved candidates. Rotate credentials
  without changing generation, then replace the generation. Disconnect at
  30, deliver a late report from 25, and recover with zero watts at 40.
- `control`, `ownership` and `uncertain` start with an off switch at 20.
  Change ownership just before handoff, or lose the reply after accepting
  the command and report on at 40 after an outage at 30.

These cases test the contract, not real lock ordering, adapter timeouts or
storage durability. Before cutover prove those with the owning integration
suites, including competing writers, cancellation and restart.
