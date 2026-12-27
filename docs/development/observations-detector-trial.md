# Ordered dryer recovery trial

For [#1061](https://github.com/prism3d-app/prism3d/issues/1061), one enabled
dryer accumulated **6,409 pending pairs in 25 simulated hours**. A 5,760-row
limit (one day at 15 s) would not even cover the **last 24 hours**: 6,169
pairs arrived in that window. Reserve time **and** bytes independently of
graph retention. These are proxy measurements, not an installed default.

## Reproduce

From the repository root, with local Docker for the disposable PostgreSQL
fixtures (also used for Filament's peers in its SQLite pass):

```sh
cargo test --locked --release -q -p prism3d-observations --test dryer trial:: -- --ignored --nocapture --test-threads=1
FILAMENT_TEST_ENGINE=sqlite cargo test --locked --release -q -p filament-service --test locations automatic::trial:: -- --ignored --nocapture --test-threads=1
FILAMENT_TEST_ENGINE=postgres cargo test --locked --release -q -p filament-service --test locations automatic::trial:: -- --ignored --nocapture --test-threads=1
```

These opt-in tests use fresh owner databases and the same
[generated projections](../../crates/test-support/src/dryer_trace.rs).
No device, provider, graph data, credentials or workshop trace is needed.
This is a stress variant of the [benchmark](observations-benchmark.md)
dryer scenario, not a calibrated frequency distribution. Time below is
relative to one already handled input at 0 s:

- 5,760 more inputs by hour 24. At 15 s past hour 24, an unavailable
  reading interrupts sustained heat. No invented samples during the next
  38 minutes. Reconnect is hot.
- Ten minutes at 1 Hz from reconnect, then 15 s cadence through hour 25.
  The burst adds 560 inputs over uninterrupted 15 s sampling and the outage
  removes 151. A second, **one-sample** outage falls between hot readings
  just two seconds apart. Standby separates the subsequent complete run.
  An optional cumulative kWh reading accompanies each usable power input.
- Observations retries every 60th pending input and both outages with the
  same ID and evidence. Filament instead receives the full pending sequence
  twice. Both tests run unpaced; the lag is event time, not a day-long soak.

## Proxy measurements, 2026-12-27 UTC

One run per owner and engine on an Apple M5 Pro (18 logical CPUs, 48 GiB),
macOS 27.0.1, APFS on the internal Apple AP1024Z SSD, Rust 1.99.1,
SQLite 3.54.1 and PostgreSQL 17.12 (`postgres:17-alpine` on local Docker
29.8.2 in OrbStack's Linux arm64 VM). Other builds and tests shared this
host. No cold-cache treatment, memory profiling, power-loss test, small ARM
board or deployed storage; this is not [#478](https://github.com/prism3d-app/prism3d/issues/478)
hardware validation or a timing guarantee.

| Observations owner | Initial bytes | Growth at 24 h | Growth at 25 h | First 24 h writes (ms) | Final hour writes (ms) | 25 h replay (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite | 98,304 | 675,840 | 765,952 | 5,181.6 | 1,011.8 | 66.0 |
| PostgreSQL | 40,960 | 1,277,952 | 1,392,640 | 110,371.5 | 14,590.6 | 133.4 |

Both growth columns are **bytes above the same empty baseline** after
migration and source activation. SQLite counts logical pages in the entire
owner DB; PostgreSQL counts `pg_total_relation_size` of `dryer_streams` and
`dryer_inputs` including indexes. The checkpoints include the initial input
(5,761 and 6,410 receipts). These are not WAL, peak disk, total bytes written
or the Filament inbox. Whole-number kWh values in most inputs can take less
space than fractional ones on SQLite.

Elapsed writes include owner transactions, receipt checks and 96 / 12
duplicate retries respectively, not setup, the first input, generation or
size probes. Replay sums the nonempty page calls after reopen, including
reader registration and coverage checks, excluding assertions. A longer
log increases the prefix scanned on each new ID and page; don't project
linear throughput or rank engines from the native versus VM timings.

**Sizing for a repeat trial:** allow at least 6,320 pending pairs per
enabled meter for a day with one such burst **without** counting on any
missing reports (5,760 + 560). The 25 h run retained more than that,
growing by about 120 / 217 bytes per receipt. Start testing with at least
1 MiB SQLite or 2 MiB PostgreSQL per such stream for that window, plus
the baseline, older retry receipts, WAL and maintenance headroom. Those
are rounded planning allowances, not tested quotas or upper bounds. Test
the installation's actual meter count, bursts, outage markers and retry
horizon together. If coverage breaks under pressure, surface a gap rather
than silently shortening the promised age.

## Observations

The [owner trial](../../observations/service/tests/dryer/trial.rs) saves the
first replay cursor in the test, commits each pair through the writer and
checks every retry is `Duplicate`. The general measurement table stays
empty. After reopening the owner, a fresh reader registration with the same
identity resumes at position 1, checks every input, version, position, cursor
and continuation flag across 26 pages (limit 256), then checks an empty tail.

The fixture moves the replay floor to position 241, exactly 24 h behind
the tail. A checkpoint 15 s older returns `Expired`; the boundary itself
resumes at 242. Even the first ID still deduplicates. Removing outage
receipts then causes `Gap`, not a partial replay. **Moving the floor does
not free storage.** There is no expiry scheduler or safe receipt reclamation
policy in this test or the current paired-input owner.

## Filament

The [Filament trial](../../apps/filament/service/tests/locations/automatic/trial.rs)
uses the existing binding, capture triggers and detector. It waits for the
first durable `(time, meter revision)` checkpoint, makes the spool link
table unavailable, publishes the backlog atomically and forces a drain
through the settings route. With the write refused, the old checkpoint,
all 6,409 pending inputs, zero sessions and zero drying entries remain.

After restoring the table, the background worker drains the inbox and
commits the final checkpoint. The API must show two interrupted sessions
for review with their exact last good readings, and one recorded 360 s
session with 85.5 W peak, 0.125 kWh and one matching spool entry. Neither
an average nor the 90 s stale timeout could explain the brief interruption.
Starting a second service on the same databases and redelivering the
backlog must leave the same sessions, IDs, checkpoint and spool history.
Both engines passed. From table restoration to observing an empty inbox
took 498 ms on SQLite and 381 ms on PostgreSQL. This includes scheduling,
worker polling and the test's database probes; it is not detector CPU time.

These are two owner tests, **not** a connected adapter. Today Filament
consumes its own `dryer_samples` in time/sequence order, not a durable
`DryerInputCursor` from Observations. This does not prove a killed process
resumes across owners, late-commit handling, or that an expired cursor
reaches human review. Before cutover, test the
[paired-input contract](observations-dryer-inputs-v1.md) through that
adapter, including consumer checkpoint and deduplication in the same
transaction as session and spool changes. Never fall back to graph means.
