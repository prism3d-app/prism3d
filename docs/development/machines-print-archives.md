# Machines evidence for print archives

The release binds [`PrintArchives`](../../apps/printers/service/src/printers/print_records/archives.rs)
to the Machines pool. It reads the job journal, not a Projects association,
the latest printer card or a filename. A print started elsewhere follows the
same path. There is no second copy of observations or archive IDs in Machines.

## Select a print for Readings

When Machines is bound to Observations, the [Printers routes](../../apps/printers/service/src/printers/http/prints.rs)
offer three read-only selections. They require Host `ViewWorkshop` before
the read and again for the same caller before returning private, non-cacheable
results. An open workshop admits an anonymous Guest, not an invalid cookie.

| GET under `/api/printers` | Selection |
| --- | --- |
| `/{id}/prints/current` | The one committed open attempt, even during warm-up before qualification. |
| `/{id}/prints/{job}` | The qualified job on that printer, open or ended. Never follows a replacement. |
| `/prints?limit=25&before=…` | Fleet page of qualified jobs, newest qualification first. Start without `before`; pass the `next` string unchanged until it is null. `limit` is 1–50. |

Each summary has `printer_id`, `job_id`, optional display captions `printer_name`
and `name` (basename only), the opening `threshold`, `recorded`, `recorded_at`,
`started_at`, `ended_at` and `outcome`. Times are UTC RFC 3339. The opening is
inclusive, the end exclusive. Open attempts have no end or outcome. A close
is `succeeded`, `failed` or `interrupted`. A provisional job has
`recorded: false` and no recording time; it is never a history item. The list returns
`{prints, next}`. Missing or conflicting evidence can shorten a page, even
to zero items, without preventing access to older pages.

The two single-job responses also include `channels`: use the pair
`(capability, id)` within that job, not the optional display `label`.
`temperature` and `fan_speed` channels must have a unique key on the original,
still-current connection and cover the opening. An empty directory says
nothing about qualification. Machines refuses a directory larger than 256
keyed bindings rather than silently truncating the ambiguity check.
Missing or ineligible jobs return 404. Changing a printer's connection
does not transfer its history to the new source.

These are selections, not authorizations to read samples. Keep both IDs
when changing channels or ranges, and recheck the original binding, interval
and access for each graph or archive read. No request selects by filename,
native job number, Storage object or current panel label.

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

Run the [selection tests](../../crates/prism3d/tests/history/observations/selections.rs)
and both archive loopback tests
with `MACHINES_TEST_ENGINE=sqlite` and again with `MACHINES_TEST_ENGINE=postgres`:

```sh
python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test history -- observations::selections observations::archives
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
