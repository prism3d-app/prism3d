# Event routing on the drying workflow

**Keep native routing for Milestone 1.** In both software trials, losing the
producer after commit left JetStream empty. Both routes needed retained owner
facts and a durable receiver checkpoint. Both recovered identical drying and
inventory results. JetStream also retained published facts across a broker
restart, but this one-process release has no independent consumer that needs
that second copy.

This is [#586](https://github.com/prism3d-app/prism3d/issues/586) evidence for
[#604](https://github.com/prism3d-app/prism3d/issues/604), consistent with
[#534](https://github.com/prism3d-app/prism3d/issues/534) and
[ADR 0010](../adr/0010-running-services.md#events-between-apps). It is not a
package test, a new transport or a measurement of an installed workshop.

## Reproduce

The [Rust example](../../crates/observations-bench/examples/event_routes/main.rs)
uses temporary files under `TMPDIR`. Native needs no server. For `nats` put
the verified [NATS Server 2.15.4](https://github.com/nats-io/nats-server/releases/tag/v2.15.4)
binary named `nats-server` on `PATH`. **Do not start it.** For example, on
ARM64 macOS, from the repository root:

```sh
mkdir -p target/event-tools
gh release download v2.15.4 -R nats-io/nats-server -D target/event-tools \
    -p nats-server-v2.15.4-darwin-arm64.tar.gz
echo 'd66e8400b8451259f3908b7098e3df59942de32266503c71ae04132b381de783  target/event-tools/nats-server-v2.15.4-darwin-arm64.tar.gz' | shasum -a 256 -c -
tar xzf target/event-tools/nats-server-v2.15.4-darwin-arm64.tar.gz \
    -C target/event-tools --strip-components 1 nats-server-v2.15.4-darwin-arm64/nats-server
export PATH="$PWD/target/event-tools:$PATH"
nats-server -v
cargo build --locked --release -p observations-bench --example event_routes
target/release/examples/event_routes native
target/release/examples/event_routes nats
cargo test --locked -p observations-bench
cargo fmt --check -p observations-bench
cargo clippy --locked -p observations-bench --all-targets -- -D warnings
```

Each invocation runs a clean trace and a separate fault trial. Require exit 0
and `verified` with the projection below. Server logs go to stderr. The
[broker fixture](../../crates/observations-bench/examples/event_routes/broker.rs)
selects a random loopback port, learns it from its child's private ports file,
supplies a fresh token through the child environment, ignores discovered
servers and creates its own subjects, file stream and durable pull consumer.
No existing broker URL, credentials, services or hardware are needed. It kills
and reaps its own child, including on ordinary errors. Use a disposable sandbox
if forcibly terminating the harness itself.

### Constrained Linux comparison

Use a local Docker engine with `rust:1.99.1-bookworm` already available.
On ARM64, repeat the download and checksum steps above with `linux-arm64`
in place of `darwin-arm64` and SHA-256
`8ce448e40add804c5ed7be3fffe6d0e821d62afe4206c3241dad5c1266434d93`.
Extract the Linux executable to `target/event-tools/linux/nats-server`
instead. Only the build needs access to Cargo dependency sources. Use a fresh
output directory and remove that directory after recording results.

```sh
mkdir target/586-linux
docker run --rm --pull=never --cpus 5 --memory 4g \
    -v "$PWD:/src:ro" -v "$PWD/target/586-linux:/out" -w /src \
    -e CARGO_TARGET_DIR=/out -e CARGO_HOME=/out/cargo -e RUSTUP_TOOLCHAIN=1.99.1 \
    rust:1.99.1-bookworm cargo build --locked --release -p observations-bench --example event_routes
docker run --rm --pull=never --cpus 1 --memory 256m --memory-swap 256m \
    --network none --tmpfs /tmp:rw,size=64m \
    -v "$PWD/target/586-linux/release/examples:/bench:ro" \
    rust:1.99.1-bookworm /bench/event_routes native
docker run --rm --pull=never --cpus 1 --memory 256m --memory-swap 256m \
    --network none --tmpfs /tmp:rw,size=64m \
    -v "$PWD/target/586-linux/release/examples:/bench:ro" \
    -v "$PWD/target/event-tools/linux/nats-server:/usr/local/bin/nats-server:ro" \
    rust:1.99.1-bookworm /bench/event_routes nats
```

## What the fixture compares

The [generator and reducer](../../crates/observations-bench/examples/event_routes/fixture.rs)
are stand-ins, not the product detector or a contract implementation.
The [stores](../../crates/observations-bench/examples/event_routes/store.rs)
are three independent, single-writer SQLite files (WAL, `synchronous=FULL`).
Observations and Machines retain one immutable row per fact. Each owner's
contiguous position doubles as identity in this single-history trial.
Filament updates its two cursors, detector progress, sessions and balances in
one transaction. An old position is a no-op, a skipped position is an error.

- **Native:** nonblocking bounded Rust channel carrying only a hint. The reader
  asks the indicated owner for its tail and reads from its committed cursor.
- **NATS:** Core notice, then the full JSON record in a single-replica JetStream
  file stream (1 MiB, discard new, default sync policy). Await publish ack,
  pull one, commit, then require a confirmed consumer ack. No batching,
  pipelining or network hop beyond loopback. Neither the Core notice nor a
  broker ack is a database transaction.

The [#495](https://github.com/prism3d-app/prism3d/issues/495) trace compresses
614 ticks at 30-second intervals into an unpaced burst. Start at ≥50 W, end
at ≤5 W, each confirmed by the next sample. A spike at tick 2 is ignored.
Heating starts at 4, cycles, then meets an explicit outage at 9. The first
session needs review: **no inferred finish or spool credit**. High power on
reconnect does not rearm detection. Standby at 12–13 does. The second session
runs from 14 to 613, including thermostat lows: **17,970 elapsed seconds**.
A leaves and B arrives at 314; credit is **9,000 s / 8,970 s**. The fixture
uses watts only, not cumulative energy, temperature or inferred dryness.

One observed job charges A 40 g; the corrected historical attribution puts
60 g on B instead. For this single job balances are projected from two 500 g
opening balances: **460/500 → 500/440 g**. No live slot lookup. The final
checkpoint is power 614, job 2, detector idle in both trials.

## Recovery checks

The fault trial uses the same readings and job revisions, moving the first
charge before the power trace to isolate the crash window.

1. A producer subprocess commits the charge and exits without SQLite close or
   notification. Verify its exit code and, for NATS, zero stream messages.
   Reopen the WAL and read Machines history to recover 460/500 g.
2. Hold back the reader for eight inputs. Each bounded live queue yields only
   four hints. Drop the native receiver or unsubscribe from Core, catch up
   the eight durable records, then publish ticks 9–13 without a live listener
   or pulls. Close all owner handles and tear down the route, including a hard
   server kill. Reopen the stores and restart the route on the same files.
   Native reads the five missing records; JetStream reopens its durable
   consumer and can also redeliver acknowledged records. Reject missing or
   foreign evidence. The outage survives the reconnect.
3. Commit the correction, close and copy all three databases while quiescent,
   with the receiver still at revision 1. On the original, reduce JetStream's
   byte cap to one and require a store rejection with unchanged message count.
   Both routes force `SQLITE_FULL` via a connection-local page limit and a
   64 KiB allocation in an after-update trigger. Check the whole receiver
   transaction rolled back. Reopen without the fault and recover revision 2
   from Machines, not the full broker.
4. Open the copied owner set with a fresh route and **no broker backup**.
   Verify the pre-correction balance, catch up and compare the entire projection.
   Redeliver the old charge, correction and first reading directly or via
   JetStream. Verify unchanged results after each delivery.

Replay cannot control equipment here. The only record variants are watts
(including unavailable) and observed job grams. Tests reject a start variant
and a start smuggled alongside a valid fact. The reducer has no equipment
port, dispatch authority or command output. In a release, only a direct
[protected dispatch](protected-dispatch-v1.md) can spend a live confirmation.
Reconcile an uncertain attempt by status, never by replaying a start.

## Measurements · 2026-12-27 UTC

One complete release-mode invocation per cell, sequentially in table order
after development runs. No cold-cache preparation or outlier removal.
Prism3D base `a03a7295`, Rust 1.99.1, bundled SQLite 3.54.1, `async-nats`
0.53.0, NATS Server 2.15.4. The client is a benchmark dev dependency only.

- **Mac:** Apple M5 Pro, ARM64, 18 logical CPUs, 48 GiB, macOS 27.0.1,
  local APFS temporary directory. No imposed CPU or memory quota.
- **Linux:** same host, OrbStack Linux `7.2.12-orbstack-00394-gbecdd6130068`
  aarch64, Docker Engine 29.8.2, Debian Bookworm Rust image. One CPU quota
  (100,000/100,000 μs), 256 MiB shared by harness, server and tmpfs, zero
  swap, network disabled except loopback. Both stores on 64 MiB tmpfs.

Startup is from immediately before opening the three files to subscriptions
ready, including server launch and setup where applicable, not Rust process
launch. Wall time covers the clean loop including producer commits, not
startup, the one-second idle interval or recovery. Growth is the difference
in summed logical file lengths before and after that loop with WAL, shared
memory and stream files still open, not allocated blocks or bytes written.

| Environment / route | Startup ms | Wall ms | Growth bytes | Live p50 / p95 / p99 μs | Committed p50 / p95 / p99 μs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mac native | 3.062 | 42.431 | 5,104,680 | 0.042 / 0.125 / 0.167 | 36.458 / 49.875 / 68.708 |
| Mac NATS | 19.699 | 169.710 | 5,154,679 | 42.959 / 76.459 / 96.041 | 223.208 / 368.208 / 438.542 |
| Linux native | 1.440 | 8.339 | 5,104,680 | 0.041 / 0.042 / 0.042 | 8.959 / 13.417 / 19.375 |
| Linux NATS | 45.794 | 77.364 | 5,154,683 | 12.792 / 30.125 / 52.834 | 86.083 / 191.501 / 630.627 |

Both nearest-rank distributions use all 616 events and the same monotonic
start immediately **after** the owner commit. Live stops on receipt of the
hint. Committed includes that time plus owner read or JetStream publish and
pull, receiver commit and, for JetStream, confirmed ack. These are serial
end-to-end costs, not independent stages to add or maximum throughput. Native
sends and receives on the same thread; its live result is close to timer
resolution. NATS uses a current-thread Tokio runtime and one connection.

| Linux process | Idle RSS KiB | High-water KiB | Idle CPU ticks (user + system) | Active CPU ticks (user + system) |
| --- | ---: | ---: | ---: | ---: |
| Native Rust | 5,160 | 5,272 | 0 + 0 | 1 + 1 |
| NATS Rust client | 6,108 | 6,264 | 0 + 0 | 3 + 1 |
| NATS server | 17,112 | 20,796 | 0 + 1 | 2 + 1 |

[Linux counters](../../crates/observations-bench/examples/event_routes/metrics.rs):
`/proc/PID/status` VmRSS after idle and VmHWM through the end of the clean
loop; `/proc/PID/stat` user/system deltas from ready to idle and idle to
finished (includes sampling, file walk and verification). `getconf CLK_TCK`
was 100. Each counter is quantized to 10 ms; a tick boundary can dominate a
short interval and zero does not imply zero work. Do not infer utilization or
sum high-water marks as simultaneous usage. The server alone was about
16.7 MiB idle, consistent with ADR 0010's earlier Linux observation. This
run did not remeasure Mac RSS or CPU.

| Environment / route | Unpublished charge ms | Restart + backlog ms | After pressure ms | Restore + catch-up ms |
| --- | ---: | ---: | ---: | ---: |
| Mac native | 1.907 | 1.631 | 1.575 | 1.406 |
| Mac NATS | 2.109 | 17.807 | 1.234 | 18.594 |
| Linux native | 0.246 | 0.135 | 0.139 | 0.243 |
| Linux NATS | 0.443 | 12.313 | 0.127 | 10.505 |

Each is a single elapsed observation through verification: after producer
exit (includes the stream-empty check), after teardown (includes restarting
the broker), after releasing the storage limit, or from opening the copied
set with a new route (excludes copying). Both broker restarts actually
redelivered **seven** of the first eight already acknowledged records before
catching up the other five. This is an observation under forced termination,
not a promised replay count. Neither route repeated a session or charge.

## Packaging assessment, not installation results

Native keeps one application process, no internal listener or broker account,
and one upgrade boundary. A crash also interrupts other modules, so recovery
cannot depend on an in-memory queue. A bundled NATS server would change that
baseline even if hidden in the same image. Never require the operator to
provide a server, credentials, subjects or streams.

| Distribution | Native lifecycle and isolation | What a self-contained broker would add |
| --- | --- | --- |
| Home Assistant App | Supervisor starts and restarts the app; owner files in persistent app storage. Ingress identity is separate from sensor availability. | Ship a pinned binary per architecture and a supervisor for both children. Wait for authenticated readiness, reap and restart with backoff, forward shutdown. Keep ports off ingress and host, quota the stream in app data, budget memory alongside the app and test App upgrades and restores together. |
| Compose | One application restart policy, private owner volumes, no messaging service or cross-install discovery. | Supervise in-container or ship a private companion with health checks, restart policy and separate volume. A companion needs an isolated network and authenticated encrypted transport, no published ports. Startup ordering alone does not handle a later broker crash; coordinate version and volume rollback. |
| Helm | One active application writer, controlled replacement and owner persistent volumes. | A pinned sidecar shares pod loopback and failure domain, not a public Service. Add per-container requests, limits, probes, shutdown ordering and stream storage. Fence overlapping rollouts; check stream format and rollback compatibility before changing images or reusing a volume. |

For any bundled server, automate per-install secret rotation, least-privilege
subject permissions and stream provisioning. Isolate admin access and files;
disable public monitoring, routes and discovery. Bound backlog and retry
cost. Surface lag, unavailable peers and full storage, retain committed facts,
and reconcile even with no wake-up. Rebuild delivery state from compatible
owner images or report a gap; never pair an old stream with a different
history. JetStream merits another look for independent or cross-host consumers,
not as a replacement for these obligations.

## Handoff to [#478](https://github.com/prism3d-app/prism3d/issues/478)

These are measurements of this proxy, **not estimates for a board**. APFS
with warm caches and a tmpfs VM do not establish flash write latency, wear,
fsync or power-loss durability. A process kill is not power loss. This
single-reader fixture omits concurrent load, per-install authority, lineage
rotation, retention expiry, PostgreSQL and the real detector, ledger,
snapshot and notification implementations. An ahead-of-tail cursor or a
hole fails here; equal positions in divergent histories require independent
[restore evidence](observations-dryer-inputs-v1.md#reader-authority-and-replay).

1. On an approved representative ARM board, record model, architecture,
   RAM, OS/kernel, CPU policy, quotas, swap, storage medium, mount options,
   free space, exact revisions and binary versions. Use a disposable local
   directory on the target persistent volume for `TMPDIR`, not tmpfs or an
   existing app directory. Run the two binaries as above, alternating order
   and retaining raw stdout, server logs and exit status for repeated cold and
   warm starts. Record per-run ranges, CPU deltas, high-water RSS, allocated
   space and device writes as well as logical growth.
2. Repeat on the actual package with real owner implementations and simulated
   inputs, at paced and burst load, with a lagging reader and a populated
   external restore. Verify the detector, exact participation and inventory,
   notification deduplication, unavailable storage, grant/lineage rejection
   and no command replay. Include broker costs only in an isolated comparison,
   not a shipping topology. Record missing board, storage and installed
   checks as outstanding, not passes.
