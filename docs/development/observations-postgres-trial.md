# PostgreSQL graph trial

This is disposable **proxy** evidence for [#1061](https://github.com/prism3d-app/prism3d/issues/1061)
and [#612](https://github.com/prism3d-app/prism3d/issues/612), not the
[installed hardware run](https://github.com/prism3d-app/prism3d/issues/478).
It compares two graph layouts, not the service recorder, detector inputs or
archives. The [original replay](observations-benchmark.md#separate-disposable-postgresql-replay)
still compares raw samples with **precomputed** buckets.

## Reproduce

Run from the repository root with local Docker. The trial needs the exact
PostgreSQL 17 Alpine image below already present, Linux `/proc` with readable
`smaps_rollup`, and several GiB free on Docker's backing store. No database URL,
credentials, mounted host files, published ports or workshop data are involved.

```sh
docker --host unix:///var/run/docker.sock image inspect \
    postgres@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
cargo test --locked --release -p observations-bench --test postgres_trial -- --ignored --nocapture --test-threads=1
```

The [Rust trial](../../crates/observations-bench/tests/postgres_trial.rs) runs
`observations-bench postgres-churn-sql <workload>` before each measurement.
It feeds the temporary script over stdin to `psql` with `tiered=false` or
`tiered=true`. The generator alone only emits SQL. **Do not run it on a
shared database.** The trial creates a fresh `--network none --pull=never --rm`
container and cluster per row. PostgreSQL listens only on a Unix socket
inside it; `dblink` opens two reader connections there. Only that container
is killed on teardown. Docker discards its anonymous data volume.

## Method

The [generated inputs](observations-benchmark.md#generated-workloads-and-semantics)
span eight days. Each hour is one raw `COPY` into a heap with a `(series, t)`
primary key and a separate time index. **Tiered** moves dense minutes aging
past 24 hours into a second indexed heap in the same transaction. Singletons
and minutes containing a null stay raw. A summary stores received and valid
counts, integer sum and extrema. The newest day remains at capture resolution.
Pruning deletes the first day in 24 hourly transactions across the applicable
tables. Input counts before and after pruning and the oldest surviving time
are checked. `pg_trial` reports physical rows, not readings represented by
summaries. Write time includes the `psql` feed, compaction and commit, not
generation, reader dispatch, waiting for results or resource sampling.

At each final-day boundary, two asynchronous readers chart all channels
of device one over the preceding six hours (five-minute bins) and seven days
(hour bins), excluding the new hour. One statement sees both tiers in a
single snapshot. The writer waits for both results after each commit.
`pg_probe` includes the server-side time through ordering and checksumming
the points, not transport to the client. The test compares point counts and
MD5 checksums over all ordered fields across layouts. `pg_concurrent` counts
only probes whose measured interval intersected the write interval and
reports nearest-rank p95. Overlap does not imply CPU contention throughout
the query.

After each ingest commit, the trial measures:

- Total graph relation lengths including indexes, and the sum of file sizes
  in `pg_wal` (including preallocated or recycled segments). Their largest
  observed **combined** size is not filesystem allocation, an in-transaction
  peak or the size of the whole cluster. WAL insertion distance measures
  generated WAL separately and can differ from WAL file lengths.
- Server proportional set size (PSS) summed over the postmaster and processes
  in `pg_stat_activity`. Linux apportions shared mappings instead of adding
  the same shared buffers to each backend's RSS. These are sampled maxima,
  not a memory cap. They exclude `psql`, the generator and unmapped OS cache.

After pruning, the test reads the entire retained inventory, then waits for
an inserted negative timestamp in a separate open transaction. It interrupts
that writer with `pg_ctl -m immediate -w restart`. `pg_restart` measures wall
time through server readiness and cumulatively through a fresh connection
and full inventory read, including Docker exec and readiness polling. It
checks stored and summary rows, represented and valid inputs, oldest timestamp
and an order-independent 64-bit fingerprint of all retained records against
the pre-crash state. The uncommitted row must not appear. The reported redo
span is the distance from the last checkpoint's redo pointer to the WAL insert
position just after pruning, not a measured count of replayed records.
Fingerprints are regression checks, not collision-free proofs.

## Proxy run, 2026-12-27 UTC

Apple M5 Pro, macOS 27.0.1, 18 logical CPUs, 48 GiB RAM, internal AP1024Z SSD;
OrbStack Linux arm64 VM (18 CPUs, about 16 GiB RAM), Btrfs data volume,
Docker 29.8.2. Rust 1.99.1, PostgreSQL 17.12, 128 MiB shared buffers,
`fsync` and `synchronous_commit` on, autovacuum and parallel query off.
There is a checkpoint after setup, not an explicit one just before restart.

One release pass, in the order shown, **indexed / tiered**. Values in MiB
use powers of two. All 192 paired probes (384 reads) agreed. All eight
restarts preserved the committed inventory, including both unavailable
dryer inputs and all eight unavailable print inputs, without the pending row.

| Workload | Inputs | Stored before prune | Physical rows pruned | Retained inputs |
| --- | ---: | ---: | ---: | ---: |
| Dryer/outage | 14,578 | 14,578 / 14,578 | 1,440 / 1,440 | 13,138 |
| Idle | 46,080 | 46,080 / 46,080 | 5,760 / 5,760 | 40,320 |
| Long print | 508,808 | 508,808 / 397,448 | 11,520 / 11,520 | 497,288 |
| Fleet | 4,147,200 | 4,147,200 / 1,728,000 | 518,400 / 172,800 | 3,628,800 |

| Workload | Write ms | Prune ms | 6 h p95 ms (overlaps) | 7 d p95 ms (overlaps) |
| --- | ---: | ---: | ---: | ---: |
| Dryer/outage | 1,194 / 567 | 352 / 47 | 2.31 (19) / 1.00 (22) | 5.06 (24) / 7.21 (24) |
| Idle | 2,170 / 4,985 | 122 / 60 | 1.23 (23) / 1.27 (24) | 13.29 (24) / 14.85 (24) |
| Long print | 3,290 / 3,646 | 66 / 107 | 47.72 (24) / 41.36 (24) | 180.24 (24) / 155.55 (24) |
| Fleet | 16,984 / 51,555 | 522 / 241 | 9.68 (24) / 8.57 (24) | 113.70 (24) / 80.53 (24) |

| Workload | Graph MiB before prune | Peak graph + WAL MiB | Inserted WAL MiB during ingest | Prune WAL MiB | Peak server PSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dryer/outage | 1.51 / 1.52 | 17.51 / 17.52 | 2.45 / 2.44 | 0.08 / 0.08 | 30.0 / 31.0 |
| Idle | 4.30 / 4.32 | 20.30 / 20.32 | 7.59 / 7.58 | 0.31 / 0.31 | 35.2 / 37.4 |
| Long print | 45.57 / 46.09 | 141.57 / 142.09 | 82.79 / 90.10 | 0.62 / 0.65 | 80.9 / 78.5 |
| Fleet | 360.99 / 420.62 | 1,048.99 / 1,428.62 | 675.53 / 993.52 | 53.65 / 27.74 | 160.2 / 156.1 |

| Workload | Redo span MiB | Restart to ready ms | Restart through verified read ms |
| --- | ---: | ---: | ---: |
| Dryer/outage | 2.53 / 2.52 | 2,710 / 361 | 2,783 / 427 |
| Idle | 7.90 / 7.89 | 457 / 3,136 | 529 / 3,208 |
| Long print | 83.41 / 90.76 | 1,695 / 1,364 | 1,834 / 1,479 |
| Fleet | 729.18 / 494.92 | 3,834 / 3,174 | 4,413 / 3,911 |

## Interpretation and limits

- In this fleet run the weekly read p95 fell by 29%, but writes took
  three times as long and peak graph plus WAL grew by 36%. Deleting
  the folded raw rows did not shrink the heap. Relation sizes after
  pruning were unchanged in every case. Do not size PostgreSQL from
  retained row counts alone or assume a tier saves disk without testing
  page reuse under normal vacuum.
- The fleet replaced 2,903,040 samples with 483,840 summaries; the long
  print replaced 115,200 with 3,840. No idle or dryer minute qualified.
  The active dryer session was all in the raw day. The outage checks
  therefore do **not** prove how an old mixed-quality minute behaves.
- These are unpaced hourly commits on a shared machine, not measurements
  of steady arrival rates. The Docker daemon and disk were busy with
  other work. Small samples and variable commit and launch costs make
  individual latencies especially noisy. The server and OS caches were
  not flushed. This was a PostgreSQL crash, not a power cut or a VM restart.
- Repeat with calibrated traces, the deployed storage and resource limits,
  normal vacuum and planner statistics, and sustained churn before sizing
  retention. Partial bins, late arrivals, multi-device chart fan-out and
  detector catch-up were not exercised. These numbers are not service SLOs
  and should not be compared with SQLite wall times.
