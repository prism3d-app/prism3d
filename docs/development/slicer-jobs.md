# Background server slices

[`slicer-service`](../../apps/slicer/service/src/lib.rs) runs inside the
[Projects program](../../apps/projects/service/src/slicing.rs) in both
Workspace and the bundle, with its own database. Stock images ship no CLI
engine. The optional Linux lane can discover a separately installed,
verified native Orca runtime for the reviewed U1 target; controlled engines
and proof images are test-only. [Connected selections](#connected-selections)
are checked independently of engine availability. The
[browser editor](3mf-round-trip.md#opening-a-model-in-slicer) does not depend
on this queue, and [browser engine execution](slicer-availability.md#host-summaries-for-settings-and-the-plate)
has no production provider.
Run `cargo test --locked -p slicer-service` with Docker available for
disposable PostgreSQL. The same suite runs against local SQLite files. On Linux
install `libseccomp-dev` and `pkg-config` before building. The isolation tests
need Linux 6.2 or later with Landlock ABI 3, syscall filtering and cgroup v2.

## One plate at a time

The [serializable values](../../crates/contracts/src/slicer_v2.rs) build
for `wasm32-unknown-unknown` without the service. An
[engine](../../crates/contracts/src/slicer_v2/engine.rs) takes a complete
prepared plate, not the printer connection, an object key or a request to
split a project. Check target and native profile support before launch.
`Engine<I>` accepts a forward-only verified input. The server verifies
the length and SHA-256 before handing it over. The browser can supply its
own stream without a filesystem or async runtime dependency. Output declares
its exact length, but is not a result until a bounded reader reaches clean EOF,
checks the length and records the digest. Cancellation covers verification,
the tool invocation and every read of its output.
Resolve profile names and `overrides` against the trusted catalog of the
pinned build, never as commands or paths. The override map holds native
setting names and values as strings, such as `{"layer_height":"0.16"}`.
Budget 128 KiB of compact JSON per effective native selection, including
profile names and overrides. This allows for more than the 446 entries
(about 45 KiB, eight empty strings) in the [OrcaSlicer 2.5.5 calibration
example](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.5/resources/calib/pressure_advance/auto_pa_line_dual.3mf).
An empty string can be a native value. Reject unknown names and unsupported
values in the adapter. Never run scripts or custom G-code hooks.
Treat all file contents as untrusted. A production
adapter must isolate the CLI, disable profile scripts, bound its output
before buffering and return only normalized messages. Dropping an invocation
must stop the work. Browser execution stays local; failure is not permission
to submit to the server.

Return a complete G-code, binary G-code or sliced 3MF file. A time or material
estimate can be unknown. Material estimates follow filament profile order;
total milligrams include any separately reported support and purge. Message codes identify the reason independently
of text. Mark a thickened detail as a note, a skipped detail as a warning.
Part, layer and position in microns are optional. No engine has a print port.

Slicer renders estimates and notices from the exact completed server result opened in **Results**.
The native profiles on that result name the filament rows; the current picker never renames an older result.
Missing measurements stay unknown independently, and the preview does not report a plate total if a
filament total is missing. Support and purge are listed separately, not added again. The current
server web summary supplies warning or note text, not a part location; the preview does not infer one.
Multi-plate totals use the same current completed targets as Download. Sum each metric independently;
if one included target did not report that metric, the combined metric is unknown. Show the included
plate count and each of those plates, even if not all plates have a current result. A sibling result
changes the totals without replacing the selected preview or changing its camera, range, or filters.

## Release responsibilities

The full Compose and Helm configurations enable server jobs by default.
The Projects process starts them with `PRISM3D_SLICER=enabled`; `disabled`
or an absent setting omits the job routes, engine probe and worker. The
[personal browser preference](slicer-availability.md#personal-selection-across-devices)
can still open the same dedicated Slicer database on first use without
mounting job storage. A Home Assistant package must
select `home_assistant`, which reports `home_assistant_isolation` and does not
start a worker. No Home Assistant package is published today.

The worker starts independently of Library. If Slicer cannot start or the
worker returns a storage error, replace its private route handler with an
unavailable response and reopen after 1, 2, 4, 8, 16, then at most 30 seconds.
Reopen verifies the same history and file inventory. Shutdown stops the worker
before releasing the Projects lock. See the [deployment settings](../../deploy/alpha/deployment.md#server-slicing-requirements).

Only a release that selects Slicer opens `Jobs`, installs the private
[routes](../../apps/slicer/service/src/http.rs) and owns one `Worker::run`
future. Hold exclusive deployment ownership and verify history before
opening the dedicated SQLite file or PostgreSQL database. Do not run overlapping
writers, treat a divergent restore as a restart or declare a snapshot ready
without this owner. Supervise store errors. Dropping the worker for shutdown
leaves unfinished work in the database, not in the closing tab.

Mount behind the same sign-in check as Library. Only the trusted release
adapter inserts an `Arc<Caller>` extension. The
[release ports](../../apps/slicer/service/src/ports.rs) must check the
signed-in profile on **every request**, and Projects independently checks
the exact source and the destination on save. Only Admin can configure shared
preferences. Never accept a browser-supplied profile or persist a cookie.
The worker can finish an accepted private snapshot after the session ends.
It uses no session and has no background Library read or save operation.
Only a newly authorized request by the original submitter can disclose or
save the result. Shared Library access does not make unsaved results shared.

Standalone Workspace supplies model, nozzle and profiles without Machines.
Only the full release accepts a connected printer selection. It selects
settings, never proves live state or grants control. Home Assistant requires
proven runtime isolation before offering server slicing. It remains unavailable
in a Home Assistant app until the app supplies a trusted identity for each
request, storage for private jobs, background execution after disconnects,
and the same kernel, scratch and memory guarantees. No background session or
Home Assistant token belongs in the launcher.

## Connected selections

Omit `connected` for a model-only slice. In the Workshop, a selection like
`{"connected":"f06c8d7b-f657-4db0-a476-1558771070e2","target":{"maker":"other","model":"snapmaker-u1","nozzle_microns":600}}`
uses the shared printer UUID and exact Machines catalog **ID**, not the
printer's display name. The maker is `bambu_lab`, `prusa` or `other`.
An offline printer is still visible. An addressless history row, an unknown
or generic model without a verified maker and a personal-only Prusa Connect
binding are not eligible. A linked printer uses its shared local identity.

After Host admission, Projects sends only the UUID, maker and model to the
[private Machines check](../../apps/printers/service/src/printers/slice_target.rs).
It compares the saved shared fleet entry, not a live reading or a print grant.
The selected nozzle stays in the job; a reported mismatch never denies slicing.
No printer, credentials, cookie or plate bytes are needed for the check.
Only a `204` admits the selection. Slicer returns `404 not_found` for missing
or hidden entries, `422 invalid` for a mismatch and `503 dependency` if it
cannot verify the target (including standalone). Never silently remove the ID.

Check on preference reads and Admin changes, availability, before accepting
plate bytes, again after upload and on explicit retry. Check ownership before
retrying a stored target. A later loss of visibility does not cancel accepted
work or prevent its owner from viewing, cancelling, downloading or saving it
with the usual source and destination checks. Neither the worker nor a
model-only request needs Machines. See [package wiring](../../deploy/alpha/deployment.md#server-slicing-requirements).

## Isolating a command-line tool

Only a trusted adapter supplies the paths in
[`Tool`](../../apps/slicer/service/src/sandbox.rs), the launcher path and
native arguments. Pin a non-writable executable, the runtime loader and a
directory containing only the tool's resources and libraries. The input must
be a verified, private regular file held stable until the invocation ends.
Check the tool version and settings independently. `Sandbox::probe` verifies
the kernel policy in a separate process **without** running the tool. It
cannot establish that a particular CLI or profile works.

The launcher starts with no inherited environment or application descriptors.
It sets a parent-death signal, limits CPU affinity and resources, drops the
ability to gain privileges and installs both controls before `exec`:

- Landlock requires ABI 3 in full. Runtime and input are read-only. Only the
  private directory permits writes, regular files, folders and renames.
  The adapter must use that directory for home, temporary files and output.
  Landlock is not a separate mount namespace: metadata such as whether a path
  exists is not secret.
- The syscall allowlist denies network and local sockets, process creation,
  inspection of other processes, privilege changes and unneeded I/O interfaces.
  File-descriptor control permits duplication, descriptor and status flags,
  and ordinary record locks. It rejects `O_ASYNC`, owner and signal selection,
  notifications, leases and all `ioctl` operations. Sharing a UID with Projects
  does not authorize sending it signals.
  Only the thread form of `clone` is permitted. A wrapper that needs to
  launch a helper is not a supported tool. The child never inherits an API,
  printer, database or Storage connection.

Map a failed probe to a plain explanation. For example `landlock` with a
6.1 kernel means “Server slicing needs Linux 6.2 or newer. This server has
6.1.” On a newer kernel explain that file isolation must be enabled. Distinguish
`seccomp` (syscall filtering), `scratch` (missing or incorrectly sized private
mount) and `not_installed` (missing program or runtime). No failure may prevent
Library startup. A tested package must still prove these checks with its
actual tool and deployment.

Check `ProbeError::MemoryAccounting` separately from plate errors. It means
“Server slicing needs readable cgroup v2 memory accounting for Workspace.”
Require the private cgroup root (`0::/`), `memory.max`, `memory.current` and
both `inactive_file` and `active_file` in `memory.stat`. A `max` ceiling means
unbounded, not missing. Never substitute host-wide counters when the
container's own group is hidden.

The supervisor samples process peak resident memory and node and cgroup
headroom every 100 ms. At admission and while running, estimate the group's
working set as `memory.current` minus the sum of `inactive_file` and
`active_file`, floored at zero. Depending on the kernel, either list can hold
reclaimable file cache. The scratch tmpfs is charged on the anonymous lists,
so it is not subtracted. At admission reserve the full tmpfs and another
1 GiB for Workspace out of the lesser of node available and container remaining
memory. The hard address-space cap is the remainder, up to 8 GiB. Require at
least 768 MiB for the child. The resident cutoff is three quarters of its
address-space allowance, up to 3 GiB. Use `Sandbox::minimum_free_mib` for
the minimum to **start**, not a prediction of model complexity. Report
“Not enough memory on the server for this plate” on `memory`.
If Linux drops the child’s resident field at exit, keep the headroom check
and wait at most one sample interval for the actual exit. A live child
without a sample, or one with a measured overrun, is stopped.

The worker runs one plate at a time. Launch on a long-lived runtime thread:
the Linux parent-death signal follows the thread that started the child,
not just the process. Pin the child to at most two available CPUs, use two
allocator arenas, and bound elapsed time to 30 minutes. CPU time sums across
threads, so the backstop allows 3600 CPU seconds. `RLIMIT_NPROC` is a
1024-thread **per-real-UID** backstop, not a private worker quota: it counts
Workspace and can count unrelated containers using the same UID.
Limit open descriptors to 128, disable core
dumps and cap each file at half the mount. A full mount is `disk_full`, even
if the command exits successfully. Reject non-regular results and clean up on
completion, cancellation and failure. The owner and child still share a
memory group. The kernel address-space cap, scratch quota and reserved
headroom matter because sampling alone cannot stop a burst. The child is
the preferred OOM victim, but concurrent memory pressure or group OOM can
still take down Workspace.

On ARM64 the [large OrcaSlicer trial](https://github.com/prism3d-app/prism3d/issues/1161#issuecomment-8136175959)
needed about 2 GiB resident for one plate, 128 MiB G-code and 29 MiB sliced
3MF. The [finer run](https://github.com/prism3d-app/prism3d/issues/1161#issuecomment-8136887179)
exceeded both 4 GiB virtual and 3 GiB resident. These are sizing data, not
profile conformance. The [OrcaSlicer increment](orca-server-slicer.md) defines
the separate adapter, packaging and support checks.

### Resource smoke check

Run the [Rust smoke example](../../apps/slicer/service/examples/sandbox_smoke.rs)
only in a disposable, network-disabled Linux container with no host mounts.
Build `project-service`, `slicer-launch` and `sandbox_smoke` for that image
(`cargo build --locked -p project-service -p slicer-service --bin project-service --bin slicer-launch --example sandbox_smoke`).
Copy the three executables side by side. Use a non-root UID 10001, no new
privileges, a 2560 MiB memory limit and a dedicated empty tmpfs at `/run/slicer`
(`size=256m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev`). Run
`sandbox_smoke`. It starts the real Projects program with disposable databases
in the same container. The fixture writes 1664 MiB to disposable local disk
to exercise reclaimable cache, and verifies the tool can create a thread while
160 other threads of the same UID are alive. It checks Library while a controlled tool allocates
memory and after both the memory and scratch failures. This checks shared
resource behavior, not release routing or authorization.

## Private HTTP contract

`GET /api/slicer` reports `{"state":"empty","installed":[]}` when no adapters
are installed, `installed` with the registered server IDs otherwise, or HTTP 503
`{"state":"unavailable","reason":"..."}` during startup or an outage.
Hide an empty option; show an unavailable reason. A registered adapter still
needs the per-target availability check.

Explicit Save binds the submitter's `save_id` to the job, plate, destination,
name and exact result bytes. The editor should remove a suggested `.3mf`,
`.gcode` or `.bgcode` suffix before submitting the stem. Replaying a changed
intent returns 409, even if two plates happen to produce identical G-code.
The device-source variant also binds the original filename and its bytes.
It publishes the original, sliced result, and their exact revision link in
one Library save. The prepared plate digest in the recipe still describes
the bytes that went into the engine, not the whole original file. A refused
save neither creates a project nor leaves a source file on its own.
An ordinary upload and a server save cannot replay one another. A Library rejection of an
oversized or over-expanded 3MF returns `413 limit`, not a temporary outage.
The existing per-plate save always adds a sliced file. A reviewed batch item
can instead name an exact earlier sliced revision as its parent. Projects
checks the same source, prepared bytes, and known plate number before
publishing it as a new revision under ordinary writer and file locks. Equal
names do not select a parent. Earlier metadata without a plate number is
eligible only as a reviewed exact-input candidate.

The save review reads `GET /api/projects/library/{project}/revisions/{source}/server-slice-history?input_sha256=…&number=…&format=…`.
This bounded read returns up to twelve compatible current tips, one per
sliced file, without getting result bytes. The comparison reads the prior
recipe and compares it with the fresh selected recipe. A catalog without
the older exact version must not imply that the old result can be reproduced.

For a local 257 MiB transfer in each direction with both actual Caddyfiles,
put Caddy 2 on `PATH` and run `cargo test --locked -p project-service --bin
project-service -- both_release_proxies --ignored`. This opt-in trial uses
loopback listeners and a controlled engine and profile endpoint. The standalone
and composed browser suites separately exercise the real Host sign-in.

Paths below are relative to `/api/slicer`. Responses are private and not
cacheable. Send JSON except for multipart submission and device-source save. Types and enum tags
are defined in the [job model](../../apps/slicer/service/src/model.rs).

| Request | Operation |
|---|---|
| `POST /preferred` | Send a `Printer` to read its preferred server. A connected printer is keyed by ID; a standalone model by maker and model, not nozzle. |
| `PUT /preferred` | Send `{printer, server}` as an Admin. |
| `POST /availability` | Send a `Request` without bytes. Show the selected build or reason and explain `retention_seconds` **before** uploading. |
| `POST /jobs` | Send `X-Prism3D-Upload: 1`. First field `plan` is JSON `{request, plates: [{id, encoding, settings, input_bytes, checksum}]}`. Declare each exact length and SHA-256 before streaming one binary field per plate, named by its UUID, in that order. `settings: null` uses the run settings; a plate can supply a complete selection for the same slicer instead, including for STL. |
| `POST /jobs/file` | Send the [current file and plate descriptions](../../apps/slicer/service/src/lookup.rs). A source is `{"device":"<draft UUID>"}` or `{"library":{"project":"<UUID>","file":"<UUID>","revision":"<UUID>"}}`. The response lists jobs for this file and identifies `current` sliced plates in each. |
| `POST /jobs/{job}` | Send `{attempt, change}`. Change is `"cancel"`, `{"edit":"<plate UUID>"}` or `"retry"`. A later attempt rejects a stale command. |
| `GET /jobs/{job}/{plate}/download` | Retrieve verified bytes as an attachment. |
| `GET /results/download` | Navigate directly with repeated `item=NUMBER:JOB_UUID:PLATE_UUID` query parameters to download a ZIP attachment. |
| `POST /jobs/{job}/{plate}/save` | For a Library job, send `{destination, save_id, name}` to explicitly save via Projects. Use a filename stem such as `Spool holder · Plate 02`, without `.gcode`, `.bgcode` or `.3mf`. The server adds the actual extension and applies Library filename rules. Return the new revision ID. |
| `POST /jobs/{job}/{plate}/save-device` | For a device job, send `X-Prism3D-Upload: 1` and multipart `plan` (`{save_id, destination, name}`) followed by `source` (original file with its filename). Select `{type:"existing", project_id}` or `{type:"new", title}`. Projects resolves storage. The sliced file comes from the authorized job, never the multipart body. Return `{project_id, source_revision_id, revision_id}` for the two saved files. |
| `POST /results/save` | Save 1–16 current Library results from one exact source in one transaction. Send `{save_id, destination, items}` where `destination` is a project UUID and each item is `{job, plate, number, name, parent_revision_id?}`. Return `{project_id, source_revision_id, revisions:[{job, plate, revision_id}]}` in selection order. |
| `POST /results/save-device` | Use the same batch `items` without parents, the device destination selector and upload marker above, and multipart `plan` plus the original `source`. Save the source once and all selected results in one transaction. The response has the same shape as `/results/save`. |

Batch receipts bind the selected results, destination and original bytes
when applicable. An exact confirmed retry returns the same receipt even
after the private jobs expire. If any plate cannot be saved, none of the
batch is published. Saving and downloading do not submit print work.

An archive requires 2–16 distinct positive plate numbers and distinct job/plate
pairs from one exact draft or Library revision. Every result must be complete,
unexpired, accessible to its original submitter and verified before the response
starts. The ZIP streams the unchanged files in plate order as `Plate-N.gcode`,
`Plate-N.bgcode` or `Plate-N.3mf`, without creating any Library or temporary
archive file. Four simultaneous archives can hold leases (`429 busy` if full).
Abandoning the response releases its remaining read leases. A read error after
preflight aborts the stream without completing the archive.

Use a fresh job UUID per intent and retain it for an identical retry of a lost
upload response. Changing bytes, target, plate order or settings under that ID
conflicts. Do not resend an expired upload. The one-run `choice` overrides the
shared preference without changing it. If the settings tag does not match the
chosen server, select its own profiles instead of translating or falling back.

Use stable plate IDs and deterministic single-plate input bytes. Hash those
bytes with SHA-256, not the enclosing project ZIP or a revision ID. For
`settings_digest` use SHA-256 of the effective `Settings` serialized as
compact UTF-8 JSON, with `slicer` then `profiles`, and in profiles `printer`,
`process`, `filaments`, `overrides` in that order. Sort override names in ASCII
order. Both digests are arrays of 32 bytes. Reopening sends the two digests
and plate ID, never the full native selection for every plate. A lookup may
include more plates than a single job; split lookups larger than 256 KiB.
Reopening after a save finds the same private job for the logical file.
Match each plate's
digest and effective settings plus the target and slicer; changing one plate
does not invalidate its siblings. The original revision is still checked on
access. Only a **successful** newer slice releases older temporary bytes of
that plate for that profile, file **and printer selection** (including connected
ID, model, maker and nozzle). Switching slicer or settings on the same printer
can replace that result. Slicing for a different printer never does.
Earlier jobs report `superseded` for only the replaced plates.

## Recovery and limits

The job document and private file references commit together. A single owner gate
orders local mutations without holding it for a slice. The worker re-reads
the attempt and plate before launch, progress writes and publication.
On restart it runs unfinished plates from the immutable inputs, marking
interrupted plates `restarted`. A missing or changed build gives
`version_changed`: offer a new slice instead of retrying that build.
A plate edit makes the old input ineligible for retry. Manual cancellation
and failures keep successful siblings; retry replaces only the unfinished
attempt. A saved Library revision or draft never depends on this temporary job.

The runner permits one simultaneous upload, 16 plates and 1 GiB input per job,
32 waiting or running plates, 512 MiB output and 64 KiB result metadata per
plate. The 4 GiB admission budget counts known payloads, job documents and
pending status growth. Storage enforces a separate hard file budget, including
staging and open downloads. It preallocates the declared length, respecting
other reservations, database headroom and an additional 512 MiB for Library.
Storage resamples after a competing reservation, up to four attempts before
reporting a transient failure. A race is not a full disk. The startup probe
requires block preallocation; without it, report that this filesystem cannot
reserve space for server slices. Do not fall back to sparse files.
If the completed result cannot fit, only that plate fails (`disk_full`).
Admission distinguishes a busy server (`429 busy`), exhausted storage
(`507 no_space`) and an oversized upload (`413 limit`).
Uploads time out after 60 seconds without incoming bytes or an hour in total
(`408 upload_timeout`), independent of the size limit. The
outer deadline is 30 minutes per plate. These are not measurements for
shipping a real slicer. No runtime check may fall back to an unprotected
process.

Expiration is measured from the last completed attempt, **not** submission.
At 24 hours, reads stop serving the temporary record. An idle worker checks
every five seconds; cleanup also runs before submission and between plates.
Deleting a terminal row cascades only to its temporary references.
This is not cache eviction of a saved revision ([ADR 0023](../adr/0023-project-app.md)).

## Private local files

The release binds [`temporary_v1`](../../crates/contracts/src/storage/temporary_v1.rs)
to one Slicer owner grant and a private `0700` directory alongside the local
Library, outside all managed roots. There is no S3 or tier fallback. A mount
failure disables Slicer, not Library. The SQL database holds only IDs, lengths,
checksums and job metadata. Storage checks the exact input before publication
and rechecks under a read lease before launch. Move `VerifiedInput` into
`Sandbox::run`; Landlock allows the selected file, not the parent folder.
This uses no extra input space in `/run/slicer`. The lease covers child exit,
even on cancellation. Save and download each get a fresh verified stream.

Storage syncs files before Slicer commits their references. An interrupted
stage, a publication without an owner commit, and an interrupted physical
unlink are reconciled against the committed inventory. Active stages and
readers retain shared locks; only an unreferenced file with an exclusive
lock is reclaimed. Refuse a wrong marker, unknown entry, nonempty unmarked
directory or unverifiable owner history. Backups omit temporary files. After
verifying the owner and Library, Storage recreates a missing or completely
empty private area automatically on the same device. No manual restore step.

At startup and on each sweep, missing files in a verified area trigger a
metadata repair, not deletion. Only a plate missing its output or its needed
input becomes `slice_again`; its references are removed in the same transaction.
A completed result with only its input missing remains downloadable and
cannot be retried. A later sweep may reclaim orphaned files. A vanished
download returns `404 not_found`; a temporary I/O or lock failure during
input verification is retryable. See [ADR 0029](../adr/0029-managed-storage.md#disposable-files).
