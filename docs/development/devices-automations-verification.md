# Devices and Automations verification

This is the [#604](https://github.com/prism3d-app/prism3d/issues/604) software
verification for [#585](https://github.com/prism3d-app/prism3d/issues/585).
Use disposable stores, loopback peers and the repository's sandboxes. No
scenario needs live equipment or sends to a real destination.

## Scenarios and evidence

| #604 criterion | Suite and expected result | Boundary |
| --- | --- | --- |
| 1. Device setup, drying, and jobs | [`delivery_dryers.rs`](../../crates/prism3d/tests/automation_readings/delivery_dryers.rs) runs one trace with direct Tasmota over HTTP and one with authenticated Home Assistant over WebSocket. Discover and bind an actual meter, see its normalized watts, interrupt a drying run with a telemetry gap, and observe an interrupted session with no finish or notification. After verified standby, record a new session and its spool visit. Restart Automations before processing; repeated preview/replay and another restart leave one wire delivery and zero equipment requests. [`delivery.rs`](../../crates/prism3d/tests/automation_readings/delivery.rs) also runs real terminal job replay and Host delivery without a sensor registration. | Test-only release composition with the real Host, Filament binding and drying worker, Observations database, rule owner and Host notification adapter. Synthetic peer traffic and spool setup; fixture deployment custody and ordered-dryer capture policy. Does not activate installed writers. |
| 2. Identity, editor, access and recovery | Supervisor sandbox: a sensor-only outage leaves verified ingress access and stock working; Core identity verification loss rejects cached access. The isolated Settings Devices and Automations editors take the supplied API through pairing, conflicts, preview, history and changing access. The Rust `automation_readings`, `automation_jobs` and `automation_drying` targets check real scoped permission, editor adapter, stale bindings, disabled capture, lost hints, ordered catch-up and deduplication. | The ingress sandbox starts throwaway Filament and a fake Supervisor/Core. The isolated browsers serve built publications with contract responses, no Rust or database. Rust attaches real owner adapters, with declared fixtures. Supervisor admission cannot provide a durable background rule grant. |
| 3. Completion-time humidity | [`conditions.rs`](../../crates/prism3d/tests/automation_readings/conditions.rs) and the Host sender cases select the independently authorized shelf at the recorded end, not the processing time. Exactly 60 seconds is eligible, at 30% is not; stale, absent, estimated, unavailable or nonpassing latest evidence does not send. A later rise does not qualify an older completion; a later drop does not undo a pass. Preview has no effect and history preserves its typed explanation. Interrupted replies do not authorize another send. Suspending the original enabler revokes the rule; discarding the dryer fact is a gap and detaching the shelf is a missing binding. | Filament has workshop-wide Admin access, not separate per-place ACLs. An Automations-only restart can catch up with the original Recorder window. Rebuilding that registration fails closed ([#1487](https://github.com/prism3d-app/prism3d/pull/1487)): no old positions advance and no later value substitutes. |
| 4. Storage, snapshot participation and benchmark | [`delivery_storage.rs`](../../crates/prism3d/tests/automation_readings/delivery_storage.rs) uses the standalone Filament local mount and the Printers-without-Library managed clip mount, each with the real Settings warning decision, fake threshold and loopback Host sender. A provider rejection settles as failure; a measured recovery across reopen clears the episode, allowing a new warning. The Storage owner tests cover outages, duplicate suppression, racing edits and receipt recovery. `automation_recovery` and the Automations `runtime` images exercise v2 participation, restore-only admission, divergent lineage and restored timer fences. | Storage warning mounts are composed in-process, not installed packages. [#1085](https://github.com/prism3d-app/prism3d/pull/1085) covers the supported local senders, including Supervisor Filament. Workshop and Workspace by Prism3D keep warnings in Settings only ([#9 scope](https://github.com/prism3d-app/prism3d/issues/9#issuecomment-8166806539), #1387 Not planned). The snapshot tests do not establish a complete roster or custody across installed owners. |
| 5. Distribution handoff | Run the package validators and the throwaway browser sandboxes below. Keep the [#478 installed checklist](#handoff-to-478-installed-platform-acceptance) separate. | The package validators render Helm and validate Compose inputs without starting a cluster. The browser sandboxes are temporary, use repository images and fixtures, and exercise current routes, not activation of the new Devices or Automations registrations. |

## Reproduce

Run from the repository root. `tools.ci.rust_postgres` starts and removes
disposable PostgreSQL when a suite needs it. For `automation_readings`, the
engine selects Host, Automations, Observations, inventory, and Machines for that
composition. The Storage mounts keep their shipping SQLite catalog on both
passes. Some other targets intentionally use independent PostgreSQL Host
fixtures or check both image formats in one test.

```sh
for engine in sqlite postgres; do
  RUST_TEST_THREADS=2 MACHINES_TEST_ENGINE="$engine" python3 -B -m tools.ci.rust_postgres \
    cargo test --locked -p prism3d --test automation_readings --test automation_drying \
    --test automation_jobs --test automation_recovery
done
RUST_TEST_THREADS=2 python3 -B -m tools.ci.rust_postgres \
  cargo test --locked -p automations-service --test runtime
RUST_TEST_THREADS=2 python3 -B -m tools.ci.rust_postgres \
  cargo test --locked -p prism3d-storage --features registry --test admin warnings::
```

The shared device conformance cases run through real provider clients. Tasmota
uses loopback HTTP. The [MQTT](mqtt.md) suite uses a local TLS broker, [ESPHome](esphome.md)
a native API responder, [Matter](matter.md) a simulated controller on disposable
Unix sockets, and [HomeKit](homekit.md) a loopback accessory with no Apple
account or public discovery. Home Assistant uses the fixture Core registry and
authenticated WebSockets. The suites check the provider's supported roles,
including unsafe/ambiguous reports and control only where that adapter supports
it. They do not constitute a provider-by-distribution matrix or hardware
conformance. The joined dryer traces inspect peer requests to verify replay
never sends a control.

```sh
for engine in sqlite postgres; do
  RUST_TEST_THREADS=2 HOST_TEST_ENGINE="$engine" python3 -B -m tools.ci.rust_postgres \
    cargo test --locked -p prism3d-host --lib -- \
    tasmota:: mqtt:: esphome:: matter:: homekit:: \
    notifications::tests::a_mounted_storage notifications::tests::a_recovery_marker
  RUST_TEST_THREADS=2 HOST_TEST_ENGINE="$engine" python3 -B -m tools.ci.rust_postgres \
    cargo test --locked -p prism3d-home-assistant --lib provider::
done
```

The test-only Tasmota clock/loopback fixture is selected by the combined
test's existing `power-fixture` feature. Check normal dependency selection
with `cargo tree --locked -e features,no-dev -i prism3d-host -p prism3d -p filament-service -p project-service`;
the package builds must not enable that feature.

```sh
bun install --frozen-lockfile
bun run --cwd apps/automations/web build
bun run --cwd apps/settings/web build
(cd e2e && bun install --frozen-lockfile && bunx playwright install chromium)
(cd e2e && PRISM3D_BROWSER_APP=automations bunx playwright test -c apps.config.ts)
(cd e2e && PRISM3D_BROWSER_APP=settings bunx playwright test -c apps.config.ts devices.browser.ts)
bun test --preload ./shared/web/__tests__/setup.ts apps/settings/web/src/sections/storage
bun run test:release
python3 -m tools.packaging.filament
python3 -m tools.packaging.workshop
sh e2e/run-ingress.sh
python3 -m tools.e2e.sandbox without-projects --output test-results/604-without-projects
sh e2e/run-projects-standalone.sh --engine sqlite --config owner.config.ts \
  projects-capacity.owner.browser.ts --output test-results/604-projects-capacity
```

The reduced Compose scenario checks that Storage Settings is usable without the
Library. The Workspace owner browser exercises actual capacity updates without
a notification provider. Neither browser replaces the fake-recipient
assertions in Rust. See [browser sandboxes](ci.md#browser-sandboxes) for
prerequisites and teardown.

## Handoff to #478 installed platform acceptance

- Use the provider-to-dryer trace and the negative and recovery cases above to
  repeat the real producer/consumer checks in supported installations. The
  packaged Devices Settings context (#600), Automations editor and worker
  (#603), and ordered dryer/Recorder registration are **not enabled** by
  #604. Keep ingress verification independent of sensor health. No extra
  authentication or local rule authority may substitute for Supervisor.
- Preserve the clean install, restart, upgrade and recovery checks for Compose,
  Helm and applicable Supervisor Apps, including the no-Core/no-message-broker
  case. Rendering Helm is not an install; the Supervisor fixture is not an App
  install or a decision on [#753](https://github.com/prism3d-app/prism3d/issues/753).
- Verify the real #975 roster and independent lineage, writer exclusion and
  reclamation fences. Repeat with the actual Observations producer, capture
  policies, populated archive inventory and a populated external restore;
  include lossless history after the tier move and cleanup under active pins.
  Retain #478's installed resource measurements and upgrade checks. A tested
  v2 Automations participant alone does not make any installed manifest ready.
- For routing measurements use [#586's findings](https://github.com/prism3d-app/prism3d/issues/586#issuecomment-8107917904)
  and the [pinned harness and reproduction instructions](https://github.com/prism3d-app/prism3d/blob/39d4addcf2a875af5c3fd0dc971fec3244f463a5/docs/development/event-routing-benchmark.md).
  These were serial synthetic runs, one per route/environment, on ARM64 APFS
  and one constrained Linux container (one CPU, 256 MiB, tmpfs), with three
  SQLite WAL stores and a stand-in reducer. They do not establish throughput,
  power-loss or flash durability, resource use of the installed owners, or
  parity across distributions. The spike's older physical-trial caveat is
  superseded by the current #604/#478 software benchmark criteria: no physical
  test is outstanding for this evidence. The separate installed software and
  [#612 Observations benchmark](observations-benchmark.md) requirements remain.
