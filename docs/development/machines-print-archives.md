# Machines evidence for print archives

The release binds [`PrintArchives`](../../apps/printers/service/src/printers/print_records/archives.rs)
to the Machines pool. It reads the job journal, not a Projects association,
the latest printer card or a filename. A print started elsewhere follows the
same path. There is no second copy of observations or archive IDs in Machines.

## Capture

1. For each configured printer key, call `active(machine, key)`. Keep the
   returned `PrintAttempt` with the provisional selection. Use its `job` and
   `target` for `Attempt::Print`, `started_at` for the opening and `binding`
   for that channel. Multiple keys must agree on the job, target, threshold
   and opening. A missing or ambiguous key, retired configuration or channel
   first seen after the opening cannot prove the session interval.
2. After the final poll settles, call `confirm(attempt, key)` for **that job**.
   This requires the same attempt, not just the same printer. A missing result is
   not evidence of a close. The `started` event and any reported end must
   match the job timestamps. A successful finish maps to `Succeeded`, a
   failure to `Failed`, and a cancellation or close without a reported
   outcome (for example, replacement) to `Interrupted`. Contradictory events
   refuse selection.
3. Pass `record.map(Session::print)`, the corresponding outcome and exclusive
   `ended_at` to [the recorder](observations-archive-chunks.md#selecting-a-session).
   The [recording threshold](README.md#print-history-recording-policy) is
   frozen at opening. Only a qualification with a committed print position
   supplies a record. A later native flow report may qualify an interrupted
   job; it never extends its interval. An unqualified close supplies `None`,
   even with warm-up samples. Eligibility and retention are still
   Observations decisions.

## Read

Reopen a closed job with `terminal(job, key)`. Require a qualified record.
Recover the existing ID from `Archives::selection(Session::print(record))`
at trusted composition. Never let a request choose a job-to-archive mapping.
Bind `PrintArchives::access` with the Host audience, that ID, the terminal
evidence and the same key. Give the consumer only the
[v1 reader](observations-archive-chunks.md#authorized-session-reads) for
`ResourceOwner::Machines`. Observations checks the association against its
own immutable journal, including the exact recorded print and channel.

Each decision requires current Host `ViewWorkshop` and a fresh Machines
snapshot matching the complete terminal evidence. The binding must still be
unique and current. A request must fit the half-open job interval, including
any warm-up after opening. This adapter grants no earlier pre-event interval.
An outage is not permission. A graph grant, Storage reference or archive ID
alone gives no read, sliced-file retrieval or equipment control.

## Software proof

Run both loopback tests
with `MACHINES_TEST_ENGINE=sqlite` and again with `MACHINES_TEST_ENGINE=postgres`:

```sh
python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test history observations::archives
```

Machines, Observations and Storage use separate disposable databases on the
selected engine. Host uses its disposable PostgreSQL fixture.

- The [live test](../../crates/prism3d/tests/history/observations/archives/live.rs)
  keeps one recorder running across two external attempts with the same
  filename. Only the attempt with confirmed flow qualifies. It compares the
  stored opening and warm-up readings with the original polls and reopens
  the authorized job interval after graph pruning. A pre-event sample
  outside that interval does not expand the caller's access.
- The [restart test](../../crates/prism3d/tests/history/observations/archives.rs)
  reprovisions after recorder restart and expects interrupted coverage even
  when the original readings survive. It checks the published data after
  graph pruning and reopening Storage, Host revocation and loss of the
  original binding. Expiry must refuse the archive read without changing
  the recorded job.

Neither test activates an installed release or a UI.
