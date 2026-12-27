# SQLite graph churn and WAL recovery

This [#1061](https://github.com/prism3d-app/prism3d/issues/1061) experiment
extends the [Observations benchmark](observations-benchmark.md). It compares
indexed samples with the same 24-hour tier rule under rolling eviction, not
with a different engine. It measures the disposable graph schema, not the
recorder, an ordered input log or a production retention policy.

## Reproduce

From the repository root, use the locked Rust toolchain and put `TMPDIR`
on the storage under test. Leave several GiB free beyond the build for WAL
growth. The benchmark owns fresh temporary directories and takes no database
path. It needs neither a service nor workshop data.

```sh
cargo build --locked --release -p observations-bench
mkdir -p target/observations-evidence
/usr/bin/time -l target/release/observations-bench sqlite-churn \
    > target/observations-evidence/sqlite-churn.csv \
    2> target/observations-evidence/sqlite-churn.time
cargo test --locked -p observations-bench
cargo fmt --check -p observations-bench
cargo clippy --locked -p observations-bench --all-targets -- -D warnings
```

Use `/usr/bin/time -v` on Linux (maximum RSS in KiB, not macOS bytes).
Append `idle`, `long-print`, `fleet` or `dryer-outage` to `sqlite-churn`
for just that pair of graphs. The same separate fleet WAL trial runs once
per invocation, regardless of the filter. `columns` records describe the CSV.
Require a successful exit: a later check can fail after earlier rows printed.
The original `sqlite` command remains the ordered, inline comparison.

## One store, two readers and two competing writers

Each variant preloads the last seven days of the existing eight-day
[generated inputs](observations-benchmark.md#generated-workloads-and-semantics),
then replays the full eight days at increasing timestamps. The boundary is a
fixture repeat, not a physical meter reset model. Preload handles aging inline
and ends with a truncate checkpoint. The measured part replaces more than a
full week of retained data in 192 unpaced hourly rounds:

1. Two read-only connections pin the same pre-round WAL snapshot with a real
   read. A barrier releases both chart queries, the foreground writer and a
   maintenance thread together. Readers release their transactions when
   their own query finishes. All four connections persist across rounds.
2. The writer appends the new hour and late data together. Each series' tick
   at the hour boundary is withheld for 25 hours, including an unavailable
   tick if present. This is delayed first delivery, not retry deduplication.
   The most recent 25 boundary ticks per series are still pending at the end.
3. On a separate connection, the tiered worker seals the hour crossing 24 h
   in one transaction, then both variants prune the oldest hour in a separate
   transaction. A minute with multiple readings and no null becomes one
   summary; the rest stay raw. Each hour is visited for compaction just once.
   Late ticks therefore stay raw even beside a sealed minute. The existing
   chart query combines both contributions; pruning removes both. This avoids
   rewriting summaries but cannot recognize duplicates of already folded
   samples, restore order or answer partial-minute queries exactly.
4. Wait for the round to finish before advancing. There is no unbounded
   maintenance queue and no estimate of sustainable arrival rate. SQLite
   still serializes writers. Both use `BEGIN IMMEDIATE`, `synchronous=FULL`,
   a 1,000-page automatic checkpoint target and a five-second busy timeout.
   Each connection has an 8 MiB cache budget and memory temporary storage.

Every 6 h (five-minute bins) and 7 d (hourly bins) read covers all channels
of the first device. Rust independently aggregates delivered samples by
series and bin and compares **every** ordered key, received and valid count,
integer sum, minimum and maximum. Zero is a value. A null-only bin has no
extrema; absent bins must stay absent. The final audit regenerates each
retained hour for **all** devices and checks both tables in time order,
including raw timestamps, nulls, late ticks, exact summary statistics and
no extra rows. These checks distinguish an outage from fabricated standby;
they cannot locate every missing tick inside a summary.

`sqlite_churn` times each transaction from begin through commit, including
automatic checkpoints. Acquisition is the time through `BEGIN IMMEDIATE`,
not just lock wait. Late insert time excludes acquisition and commit.
Elapsed includes generation, synchronization and chart checks but not
preload, final truncate or the all-series audit. Do not sum overlapping
timers. `sqlite_churn_read` uses nearest-rank percentiles of query and row
materialization time, not snapshot setup. It counts actual interval overlap
with each other query and each transaction **after acquisition** through
commit. A blank ingest p95 means no measured overlap.

`sqlite_churn_disk` gives the DB/WAL/SHM trio at the largest observed sum
sampled just after each measured commit, plus the largest WAL alone and
checkpointed DB lengths before and after churn. These are logical lengths,
not allocated blocks, bytes written or in-transaction maxima. The three
file stats are not atomic. No `VACUUM` runs; free pages can be reused.

## Release proxy, 2026-12-27 UTC

Apple M5 Pro, arm64, 48 GiB RAM, macOS 27.0.1, local APFS on an Apple
AP1024Z SSD; Rust 1.99.1 (`58cf8f9c3`), `rusqlite` 0.43.0 and bundled
SQLite 3.54.1. These are **generated proxy results**, not calibrated traces
or the small ARM and deployed storage evidence for
[#478](https://github.com/prism3d-app/prism3d/issues/478). Other builds
and tests shared the machine during this run. The command took 131.11 s;
maximum RSS was 61,784,064 bytes including generated batches, chart
comparisons, caches and audit work, not a per-connection measurement.

Each pair is **samples / background tiered**, in that order. Times below
are milliseconds unless noted. Writes, acquisition, compaction and pruning
are totals over 192 rounds; the write p95 is per hourly transaction.

| Workload | Write | Of which acquisition | Write p95 | Tier compact | Prune | Elapsed (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Idle | 2,845 / 964 | 1,184 / 747 | 63.7 / 7.7 | 278 | 2,206 / 442 | 4.62 / 2.59 |
| Long print | 6,580 / 6,095 | 2,134 / 1,948 | 93.3 / 160.6 | 4,304 | 5,997 / 1,446 | 21.49 / 12.42 |
| Fleet | 14,875 / 21,765 | 6,428 / 8,727 | 203.2 / 169.0 | 15,785 | 15,357 / 3,798 | 21.28 / 29.99 |
| Dryer/outage | 2,287 / 360 | 1,253 / 221 | 34.7 / 4.2 | 168 | 1,696 / 294 | 2.92 / 0.99 |

| Workload | Arrivals (late subset) | Late insert | Samples folded → minutes | Physical rows pruned | Late rows beside summaries at end |
| --- | ---: | ---: | ---: | ---: | ---: |
| Idle | 46,080 (768) | 3.49 / 2.48 | 0 → 0 | 46,080 / 46,080 | 0 |
| Long print | 508,808 (1,536) | 8.70 / 6.18 | 430,808 → 14,368 | 508,808 / 92,368 | 56 |
| Fleet | 4,147,200 (36,864) | 101.28 / 79.25 | 3,308,544 → 552,960 | 4,147,200 / 1,391,616 | 6,864 |
| Dryer/outage | 14,578 (384) | 0.80 / 1.01 | 3,520 → 884 | 14,578 / 11,942 | 0 |

The previous long print's unavailable tick arrived late and became visible
in the weekly chart. Its counterpart in the final cycle was still pending.
The final dryer retained both unavailable markers, with no invented points
during the gap. The previous dryer cycle aged through compaction and
eviction; the final active hours were still raw.

All **3,072 charts** matched. The two queries overlapped in every round of
this run. Below, p95s include **only** queries that overlapped foreground
ingest; `n` is that subset out of 192. The last column counts tiered
queries overlapping the compaction transaction, not necessarily ingest.

| Workload | 6 h n | 6 h p95 | 7 d n | 7 d p95 | Compact overlap (6 h, 7 d) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Idle | 96 / 75 | 1.89 / 3.76 | 169 / 189 | 19.96 / 13.89 | 164, 189 |
| Long print | 113 / 124 | 62.89 / 86.34 | 192 / 187 | 145.67 / 159.20 | 145, 172 |
| Fleet | 96 / 95 | 12.28 / 17.60 | 130 / 95 | 65.18 / 42.07 | 97, 97 |
| Dryer/outage | 67 / 85 | 6.77 / 1.62 | 116 / 186 | 22.39 / 3.99 | 111, 191 |

Sizes here use decimal MB (1,000,000 bytes).

| Workload | Initial DB | Final DB | Peak DB + WAL + SHM | Largest WAL |
| --- | ---: | ---: | ---: | ---: |
| Idle | 0.95 / 0.96 | 1.00 / 1.01 | 9.83 / 20.87 | 8.80 / 19.80 |
| Long print | 12.18 / 10.52 | 12.40 / 10.72 | 52.20 / 37.44 | 39.70 / 26.66 |
| Fleet | 94.90 / 56.30 | 95.69 / 56.94 | 104.24 / 63.44 | 8.52 / 6.47 |
| Dryer/outage | 0.32 / 0.32 | 0.33 / 0.33 | 4.50 / 4.89 | 4.14 / 4.53 |

## Large-WAL interruption

The child creates a fresh directory, disables automatic checkpoints and
commits 30 fleet hours, aging six into the lower tier. In the next transaction
it inserts another batch and compacts a seventh hour. It flushes dirty pages,
checks that the WAL grew and exits without commit, rollback or closing SQLite.
The parent requires the designated exit code and a WAL of at least 64 MiB.
It times reopen through the first real row and cumulatively through the first
weekly chart (30 h populated). Outside those timers it verifies that chart
and checks the full contents of **both** tables against only the 30 committed
hours, then times a truncate checkpoint and checks that the WAL is empty.

The 4,096-byte DB had a **72,145,352-byte WAL** and 163,840-byte SHM.
Reopen through first row took 16.49 ms and through first chart 21.44 ms.
The audit found exactly 539,808 raw rows and 17,280 minutes: neither the
uncommitted append nor the interrupted tier change survived. Checkpoint
took 63.36 ms and left a 15,183,872-byte DB. This models process exit with
the OS cache intact, not a cold boot, media failure, power loss, production
WAL size limit or detector catch-up.

## Repeatability

A second complete release run (136.77 s, 61,718,528 bytes maximum RSS)
again verified all 3,072 charts and the same arrival, fold, prune and
recovery counts. The fleet's foreground totals were 16.43 / 19.89 s and
weekly ingest-overlap p95s 76.80 / 47.24 ms. The same WAL size took
21.78 ms through first row, 30.81 ms through first chart and 151.32 ms to
checkpoint. The idle WAL maxima changed to 14.90 / 14.68 MB despite
identical input and no eligible minutes. Reader scheduling, checkpoints
and other machine load matter; in particular, do not treat the idle or
dryer timing differences as an effect of compaction alone.

## Implications

- Keep indexed samples as the starting point. Background work still competes
  for the single write lock. In the fleet run it cut final DB size by 40%
  and made weekly charts cheaper, but foreground transactions spent 8.73 s
  acquiring the writer and 21.76 s in total, versus 6.43 s and 14.88 s
  without compaction. Avoid interpreting the older inline run as a controlled
  baseline: it had neither this eviction load nor two pinned readers.
- For [#96](https://github.com/prism3d-app/prism3d/issues/96), preserve
  missing bins, null counts and raw late ticks. Treat chart statistics as
  exact only at the tested aligned boundaries, never as ordered history.
  Require a separate deduplication and lateness policy before deploying
  a compactor. This experiment supplies no bound on arbitrary late writes.
- For [#543](https://github.com/prism3d-app/prism3d/issues/543), budget for
  the WAL and checkpoint work alongside the main file. Even idle had no
  eligible minutes yet used far more than its checkpointed size. Limit
  maintenance batch size, watch writer waits and checkpoint progress and
  retest at paced rates on the intended media before setting limits.
  The observed peaks are not worst-case bounds or throughput targets.
