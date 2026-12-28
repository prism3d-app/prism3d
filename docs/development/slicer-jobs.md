# Background server slices

[`slicer-service`](../../apps/slicer/service/src/lib.rs) is an in-process
library. **No release mounts it yet.** There is no production slicer, sandbox,
browser upload or printer connection in this change. The controlled engine
and permission stand-ins live only in the
[integration tests](../../apps/slicer/service/tests/jobs.rs).
Run `cargo test --locked -p slicer-service` with Docker available for
disposable PostgreSQL. The same suite runs against local SQLite files.

## One plate at a time

The [serializable values](../../crates/contracts/src/slicer_v1.rs) build
for `wasm32-unknown-unknown` without the service. An
[engine](../../crates/contracts/src/slicer_v1/engine.rs) takes a complete
prepared plate, not the printer connection, an object key or a request to
split a project. Check target and native profile support before launch.
Resolve profile names against the trusted catalog of the pinned build, never
as commands or paths. Treat all file contents as untrusted. A production
adapter must isolate the CLI, disable profile scripts, bound its output
before buffering and return only normalized messages. Dropping an invocation
must stop the work. Browser execution stays local; failure is not permission
to submit to the server.

Return a complete G-code, binary G-code or sliced 3MF file. A time or material
estimate can be unknown. Message codes identify the reason independently
of text. Mark a thickened detail as a note, a skipped detail as a warning.
Part, layer and position in microns are optional. No engine has a print port.

## Release responsibilities

Only a release that selects Slicer opens `Jobs`, installs the private
[routes](../../apps/slicer/service/src/http.rs) and owns one `Worker::run`
future. Hold exclusive deployment ownership and verify history before
opening the dedicated SQLite file or PostgreSQL database. Do not run overlapping
writers, treat a divergent restore as a restart or declare a snapshot ready
without this owner. Supervise store errors. Dropping the worker for shutdown
leaves unfinished work in the database, not in the closing tab.

Mount behind Host admission for a dedicated audience. Only Host inserts an
`Arc<Caller>` extension. The [release ports](../../apps/slicer/service/src/ports.rs)
must recheck the exact session and Member/Admin grant, hold the permission
through use and independently check Projects access. Only Admin can configure
shared preferences. Never trust profile headers or persist a cookie. Recheck
the submitter and original grant revision for background execution **and**
publication; neither the saved IDs nor a process-local grant suffices alone.
Check the current destination separately when saving. No other profile can
manage the job, even one with access to the same Library revision.

Standalone Workspace supplies model, nozzle and profiles without Machines.
Only the full release can verify a connected target. Resolve the target from
Machines and reject a mismatch. The packaged Projects process currently has
only per-request proxy admission. That is insufficient to implement background
access. Home Assistant also needs independently revocable background authority
and proven runtime isolation before offering server slicing.

## Private HTTP contract

Paths below are relative to `/api/slicer`. Responses are private and not
cacheable. Send JSON except for the multipart submission. Types and enum tags
are defined in the [job model](../../apps/slicer/service/src/model.rs).

| Request | Operation |
|---|---|
| `POST /preferred` | Send a `Printer` to read its preferred server. A connected printer is keyed by ID; a standalone model by maker and model, not nozzle. |
| `PUT /preferred` | Send `{printer, server}` as an Admin. |
| `POST /availability` | Send a `Request` without bytes. Show the selected build or reason and explain `retention_seconds` **before** uploading. |
| `POST /jobs` | Send `X-Prism3D-Upload: 1`. First field `plan` is JSON `{request, plates: [{id, encoding}]}`. Follow with one binary field per plate, named by its UUID, in that order. |
| `POST /jobs/file` | Send `{"device":"<draft UUID>"}` or `{"library":{"project":"<UUID>","revision":"<UUID>"}}`. Read your jobs again on reopen. An expired temporary result is no longer sliced. |
| `POST /jobs/{job}` | Send `{attempt, change}`. Change is `"cancel"`, `{"edit":"<plate UUID>"}` or `"retry"`. A later attempt rejects a stale command. |
| `GET /jobs/{job}/{plate}/download` | Retrieve verified bytes as an attachment. |
| `POST /jobs/{job}/{plate}/save` | Send `{destination, save_id}` to explicitly save via Projects. Return the new revision ID. |

Use a fresh job UUID per intent and retain it for an identical retry of a lost
upload response. Changing bytes, target, plate order or settings under that ID
conflicts. Do not resend an expired upload. The one-run `choice` overrides the
shared preference without changing it. If the settings tag does not match the
chosen server, select its own profiles instead of translating or falling back.

## Recovery and limits

The job document and private plate bytes commit together. A single owner gate
orders local mutations without holding it for a slice. The worker re-reads
the attempt and plate before launch, progress writes and publication.
On restart it runs unfinished plates from the immutable inputs, marking
interrupted plates `restarted`. A missing or changed build gives
`version_changed`: offer a new slice instead of retrying that build.
A plate edit makes the old input ineligible for retry. Manual cancellation
and failures keep successful siblings; retry replaces only the unfinished
attempt. A saved Library revision or draft never depends on this temporary job.

The initial controlled runner permits one simultaneous upload, 16 plates and
32 MiB input per job, 32 retained plates across all jobs, 64 MiB output and
64 KiB result metadata per plate. Uploads time out after 120 seconds. The
outer deadline is 30 minutes per plate. These are not measurements for
shipping a real slicer. Kernel-enforced CPU, memory, disk, file, process
and network restrictions are a separate prerequisite. No runtime check may
fall back to an unprotected process.

Expiration is measured from the last completed attempt, **not** submission.
At 24 hours, reads stop serving the temporary record. An idle worker checks
every five seconds; cleanup also runs before submission and between plates.
Deleting a terminal row cascades only to its temporary inputs and results.
This is not cache eviction of a saved revision ([ADR 0023](../adr/0023-project-app.md)).
