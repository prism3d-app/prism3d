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

## Opening the live view

Machines advertises `print_readings: true` on list and stream cards only
when the print routes are mounted. Without it, keep the device panel
and never probe a print endpoint. Installed activation belongs to #478.

`GET /api/printers/{id}/prints/current?series=bed` accepts the opening
tile's browser key as a preference. `preferred` is the eligible
`{id, capability}` pair or null. The complete directory remains available;
do not match a display label or substitute a different sensor. A card's
start time can invalidate an open view but cannot select a job. Only the
current selection supplies the job ID for the [print graph](observations-measurements-v1.md#a-selected-prints-graph).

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

After `with_history`, the release can bind `Sessions::with_print_archives`
to [`prism3d::print_archives`](../../crates/prism3d/src/print_archives.rs).
Use the same Observations owner and its own Storage port and grant. This
does not activate capture or archive reads in installed packages.

`GET /api/printers/{id}/prints/{job}/archive?capability=temperature&channel={uuid}`
selects a **closed, qualified** print and one of its `(capability, id)` pairs.
Omit `from` and `to` for the whole job, or supply either UTC RFC 3339
boundary for a smaller half-open interval. An empty, reversed or out-of-job
interval returns 422, not a clipped request. Unknown parameters return 400.
An absent or ineligible selection returns 404. A changed connection cannot
inherit access even if its new channel has the same name.

The [handler](../../apps/printers/service/src/printers/http/prints/archive.rs)
reopens `terminal(job, key)` using the selected key, binding and bounds.
At trusted composition, `Archives::reader_id(Session::print(record))` finds
only a candidate ID, including for a tombstone. Never expose the result of
the publication worker's `selection` lookup as an expiry decision: that lookup
does not check the requested channel. Bind `PrintArchives::access` with the
Host audience, the ID, terminal evidence and the same key. Use the
[v1 reader](observations-archive-chunks.md#authorized-session-reads) for
`ResourceOwner::Machines`. Observations checks the exact recorded print
and channel in its own journal before reporting publication state.

Each decision requires current Host `ViewWorkshop` and a fresh Machines
snapshot matching the complete terminal evidence. After preparing the
response, Machines rechecks the selection and the same caller under the
printer's history fence. Losing access suppresses even the archive state.
No pre-event sample before the opening, Storage reference, sliced file or
equipment permission is returned. There is no graph fallback.

Authorized 200 responses carry `printer_id`, `job_id`, `capability`, `channel`,
`unit` (`celsius` for `temperature`, `percent` for `fan_speed`), `from`, `to`
and `state`. Responses are private and not cacheable.

| `state` | Meaning for this selection |
| --- | --- |
| `not_saved` | No matching archive for this record and channel. |
| `pending` | Publication is not finished, even if staged bytes exist. |
| `expired` | Observations has unlinked the matching archive. |
| `unavailable` | The journal or archived evidence could not be verified. |
| `over_budget` | The release's deadline or decoded-byte allowance was exhausted. No prefix is returned. |
| `verified` | The requested slice was verified and has no recorded session gaps in that interval. |
| `verified_partial` | The slice was verified but includes one or more session gaps. |

Only the two verified states have `observations` and `session_gaps`. Exact
observations stay in delivery order. Each has `at` and `quality`. A `measured`
or `estimated` reading has `value` and a nullable `target`. An `unavailable`
reading marks a channel outage, without numeric fields. Each session gap
has `from`, `to` and `reason` (`disabled`, `capacity`, `interrupted` or
`sampled`). These are **session-wide** limitations clipped to the requested
interval, not channel outages. Neither an empty slice nor the last sample
establishes a precise cutoff.

## Software proof

Run the [selection tests](../../crates/prism3d/tests/history/observations/selections.rs),
print graphs and archive loopback tests
with `MACHINES_TEST_ENGINE=sqlite` and again with `MACHINES_TEST_ENGINE=postgres`:

```sh
python3 -B -m tools.ci.rust_postgres cargo test --locked -p prism3d --test history --test printer_events
```

Machines, Observations and Storage use separate disposable databases on the
selected engine. Host uses its disposable PostgreSQL fixture.

- The [print graphs](../../crates/prism3d/tests/history/observations/print_graphs.rs)
  follow one external print through restart, failure and a same-name retry.
  The single bed still has one Observations series and no legacy Machines
  samples. A disabled phase and an outage have different gaps; neither
  contributes a zero. The [retained graph tests](../../crates/prism3d/tests/history/observations/print_graphs/retained.rs)
  check the 360-item budget: all 361 measurements contribute to the summary,
  but 361 estimates require a shorter interval. A client cannot raise the cap.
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
- The [HTTP tests](../../crates/prism3d/tests/history/observations/archives/http.rs)
  use the same recorder and publication path. They move a finalized
  frame to a second disposable tier and reopen both owners. Starting with
  the history page, the selected run and channel lead to an expired graph
  but the same verified partial recording. The tests take the destination
  offline, restore it and damage the copy. They also change Host access and the
  selected binding between verification and delivery.

See [browser coverage](browser-coverage.md#active-print-readings) for the
separate UI fixtures and [Help](../../apps/printers/help/monitor.md#read-a-print-graph)
for what the readings mean. Installed activation and upgrades belong to
[#478](https://github.com/prism3d-app/prism3d/issues/478).

### Workload evidence

- [#612](https://github.com/prism3d-app/prism3d/issues/612):
  [generated idle, long-print, fleet and outage workloads](observations-benchmark.md#generated-workloads-and-semantics)
  compare storage layouts. The [SQLite and PostgreSQL results](observations-benchmark.md#proxy-results-2026-12-22)
  are not comparable latency trials: only SQLite ran concurrent ingestion.
  [Selective archive reads](observations-benchmark.md#bounded-selective-reads-and-unfinished-chunks)
  measured a ten-minute slice with explicit byte and time limits; cache
  hints do not prove cold media.
- [#615](https://github.com/prism3d-app/prism3d/issues/615):
  the [recorder and retirement trial](observations-benchmark.md#printer-recorder-and-retirement-trial)
  kept both outage edges while reducing 905 print inputs to 65 stored rows
  at a 30-second interval on each engine. These unpaced runs measure owner
  work, not sustained device rates, browser latency or a deployment budget.
