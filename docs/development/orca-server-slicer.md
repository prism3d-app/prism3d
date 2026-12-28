# First OrcaSlicer server increment

[#1161](https://github.com/prism3d-app/prism3d/issues/1161) builds on
[#1159](https://github.com/prism3d-app/prism3d/issues/1159),
[ADR 0034](../adr/0034-slicing.md) and the existing [Slicer jobs](slicer-jobs.md).

## Proof before enablement

First run the official executable directly through `Sandbox::probe` and
`Sandbox::run`. Use original, disposable Rust fixtures, a non-root,
network-disabled Linux container, no host mounts or credentials, the normal
seccomp and Landlock policy, and a bounded private tmpfs. Do not run AppRun,
shell wrappers, helper programs, profile scripts or supplied G-code hooks.
The earlier ARM64 experiments in the issue used a different filter and a
test-only layer-change override, so they do not prove this path. Verify native
Linux ARM64 and x86_64 separately; running an x86_64 container on ARM64 does
not qualify. Record the runtime, kernel, exact artifacts, selected profile
and positive and negative trial outcomes for each architecture.

The [Rust compatibility test](../../apps/slicer/service/tests/orca_sandbox.rs)
expects the direct executable at `/opt/orca-proof/bin/orca-slicer`, with its
shared library closure in `/opt/orca-proof` and the platform loader in its
normal path. Make this tree non-writable by the test UID. Build the test and
`slicer-launch` together with
`cargo test --locked -p slicer-service --test orca_sandbox --no-run`. Run the
test executable reported by Cargo with `--ignored` in the offline container,
keeping `slicer-launch` at its compile-time executable path. Use UID 10001,
a private cgroup v2 namespace, two CPUs, a 4 GiB memory limit and an empty
`/run/slicer` tmpfs (`size=256m,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev`).
The test creates its input under a separate `/tmp`; no result is sent
anywhere. This uses geometry-only fixture settings, not printer defaults.

The Projects-path trial additionally builds the `project-service` binary
tests (`cargo test --locked -p project-service --bin project-service --no-run`).
Put the same checkout's `slicer-launch` at `/usr/local/bin/slicer-launch` and
run the test executable with
`--ignored --exact slicing::tests::orca::projects_slices_verified_plates_with_real_orca_without_offering_u1`.
Give the disposable Projects fixture enough `/tmp` space for Storage's
normal reservation check (the trial used a separate 1 GiB tmpfs). Never
replace or enlarge the 256 MiB child scratch to make the fixture pass.

The instrumented Rust shared-owner lane runs both proofs in the
[test-only runtime](../../docker/orca-proof.Dockerfile). These runs are
separate from release packaging. On a supported native Linux Docker host,
run `python3 -B -m tools.ci.rust_owners test shared <artifact-directory> --orca-proof`
to reproduce the lane. The tests run without network or host mounts; their
measured profiles are included in the owner artifact. Failure to prepare the
runtime, enforce the policy, run the tests or collect their profiles fails
the lane rather than substituting another test.

The `slicer-orca` job builds the `orca-runtime` stage before compiling the
test harness. BuildKit reuses the runtime layers from a native-architecture
Actions cache. Only this repository's `main` pushes and manual Main coverage
runs write the cache. On a miss the download retries transient failures and
the build checks both the AppImage and extracted executable against the
pinned digests. The exported runtime excludes the download and extraction tools.

CI loads this stage into the runner's Docker daemon, then builds the proof
with the current checkout's launcher and instrumented test binaries. No test
executable, profile or result is restored from the runtime cache. Leave
`PRISM3D_ORCA_RUNTIME` unset locally to build both stages together.

Native ARM64 proof: Debian 13 on Linux `7.2.12-orbstack-00394-gbecdd6130068`.
The release's direct ELF refused a malformed STL, then produced bounded G-code
with extrusion moves from an original 10 × 8 × 3 mm fixture. Both attempts
left scratch empty after their handles were dropped. The successful input was
an extensionless file with a fixture-owned `.stl` alias; Landlock was given
only the extensionless file. No launcher, seccomp or Landlock change was
needed. One untraced run reported `Memory` for the small box; two immediate
reruns passed. With syscall tracing the earlier supervisor reproduced this
twice in 18 attempts: the process lost the resident-memory field at teardown,
the immediate wait saw no status, and the eventual exit status was zero.
The supervisor now waits at most one existing sample interval for an exit
when just that field is missing. Measured memory overruns, low headroom and
unreadable accounting still stop the attempt. The hard limits are unchanged.
All 18 traced reruns passed after the change.

Native x86_64 proof: the [RWX run](https://cloud.rwx.com/prism3d/runs/01a2bdbe5690768793aafb6fd25493fd)
used Linux `7.0.0-1021-aws`, the native Debian 13 library closure, the default
Docker seccomp policy and private cgroup v2. Both Rust proofs passed under
the mandatory Prism3D sandbox. The first build placed the test launcher
under `/tmp` and hid it when mounting the private `/tmp`; placing it at the
same executable path outside the tmpfs corrected the harness, not the policy.

## Pinned inputs and provenance

Use the official [v2.5.5 release](https://github.com/OrcaSlicer/OrcaSlicer/releases/tag/v2.5.5).
The tag resolves to [source commit `3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a`](https://github.com/OrcaSlicer/OrcaSlicer/tree/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a).
Verify the release artifact before extraction, not after execution.

| Native Linux architecture | Official Ubuntu 24.04 AppImage | SHA-256 |
| --- | --- | --- |
| ARM64 | `OrcaSlicer_Linux_AppImage_Ubuntu2404_aarch64_V2.5.5.AppImage` | `7ab490c9a528a418dfbc894c34e933bf6d0678f3277bfc2f313d81507b1c1367` |
| x86_64 | `OrcaSlicer_Linux_AppImage_Ubuntu2404_V2.5.5.AppImage` | `9b54233d2d9bea7f670a5a80db4b4c27c8368e9f07950832caf476ea811586d6` |

Both verified ELF files require `GLIBC_2.38` and `GLIBCXX_3.4.32`. The
current Projects image uses Debian 12 (glibc 2.36), so these executables
are not drop-in additions to that image. Evaluate a separate opt-in Projects
runtime before considering a base image change to the default release.

For the ARM64 trial the Debian 13 slim OCI index was pinned at
`sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979`.
Use `unsquashfs` on the checked AppImage (SquashFS offset 936456 for ARM64,
944632 for x86_64) without executing the AppImage. For the ARM64 runtime,
read the trusted loader's `--list` output to assemble the dependency closure
of `bin/orca-slicer` from the image's libraries and Debian packages. The
trial used Debian's WebKitGTK 4.1, GTK 3, GL/EGL/OpenGL, GStreamer base,
FFmpeg 7, libsecret, libmspack, libSM and libICE packages. Check that the
packaged closure resolves again, without relying on a wrapper or mounted
host libs. The base image and AppImage are pinned for the trial; this is not
yet a release recipe with versions and digests for every runtime package.
The extracted ARM64 executable SHA-256 is
`f75199256a7be00bd3c318b6fac80d44294090ea818058b5378b1f46c183a74d`.
The extracted x86_64 executable SHA-256 is
`5f27be4dc9acec221933c8b96061164b14c60a9b440fcc8bbe9083db90bd82c4`
and its loader is `/lib64/ld-linux-x86-64.so.2`.

The default profile candidates come from `resources/profiles` in that same
source tree and release, not from a project, a user's desktop profile, a
remote profile service or PrintBuddy. Start with the Snapmaker U1 0.4 mm
machine, 0.20 mm Standard process and Generic PLA. Resolve and record every
inherited profile, its upstream path and digest. Do not strip required hooks
or claim printer support until the reviewed effective settings and toolpath
are proven. Profiles which require prohibited hooks are unsupported, not
grounds to substitute another profile.

The U1 candidate is not ready to offer. Its machine preset and inherited
presets supply start, end, layer-change and tool-change hooks. The Standard
process inherits `enable_prime_tower=1` from
[`fdm_process_U1_common.json`](https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles/Snapmaker/process/fdm_process_U1_common.json),
and [Orca validates](https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L2580)
relative extrusion for the wipe tower. The geometry-only test turns off
the tower and uses absolute extrusion; that is not the U1 default. Decide
how to represent reviewed vendor initialization without running custom hooks
before enabling a U1 result. Do not ship the fixture settings as a profile.

OrcaSlicer is AGPL-3.0; credit OrcaSlicer, SoftFever and upstream contributors
and retain [upstream notices](https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/README.md#license).
Before distributing anything, inventory licenses and notices for the actual
executable, runtime libraries and selected profile sources, including
vendor-specific notices. Provide corresponding source for the shipped build
and profiles, including build inputs, scripts and any local changes, with
reproducible extraction or build instructions. Do not include the optional
proprietary networking plugin. A source link or working AppImage alone does
not establish redistribution readiness.

## Adapter boundary

- The [adapter](../../apps/slicer/service/src/orca.rs) checks the direct
  x86_64 or ARM64 executable's SHA-256 against the extracted official release.
  It rejects other architectures. It is not
  registered by the release. The [Projects test](../../apps/projects/service/src/slicing/tests/orca.rs)
  injects its own geometry-only catalog and does not claim support for any
  production printer.
- Opt in; Workspace and Library still work without a binary or isolation.
  Reuse the existing `Engine<VerifiedInput>` and Projects release composition.
  A result records the pinned engine version and a digest of the exact catalog;
  a changed build or preset catalog is not a retry.
- Check the requested maker, model, nozzle and Orca profile tuple against a
  small trusted catalog before accepting a plate. Reject unknown or incompatible
  tuples and unproven overrides. An embedded project target or config is
  never authority, nor can it supply CLI arguments, paths, scripts or hooks.
  Load resolved machine, process and one filament JSON as-is. A preset with
  hooks, scripts, plugins or unresolved inheritance is not a candidate.
- Support STL and a narrow prepared 3MF format: a single plate in millimeters
  made of core mesh objects seated at Z=0, with optional X/Y translation
  and one selected filament. Reject other transforms rather than letting
  Orca move an elevated object to the bed. This is not a desktop-project
  import path. Reject vendor settings
  (including saved printer targets), embedded hooks, auxiliary files,
  non-mesh resources, external references and materials rather than dropping
  them or letting Orca interpret them. Validate under explicit input and
  expansion limits; write a fresh, private 3MF from the validated parts so the
  CLI cannot reinterpret the original ZIP directory or relationships.
  The server does not split a project, translate settings or choose a
  different printer, profile or engine.
- Stream a regular, bounded result through the existing length and digest
  checks. Use fixed progress milestones if the CLI has no verified reporting
  channel; map only recognized diagnostics to typed failures or normalized
  messages. Unknown estimates can remain unknown. Do not expose raw tool
  output. Cancellation, resource failure and timeout discard partial work;
  a following valid job must still succeed.

The offline native Projects trials exercised cancellation of a prepared 3MF
after observing the direct executable, reaping without publication, and
recovery through the same jobs API. A malformed STL and a 3MF with vendor
settings each failed without discarding a successful sibling. The 3MF
result used the requested second test model, nozzle and preset tuple and
kept the build item's X/Y translation. Downloaded bytes matched their
recorded digests. Neither synthetic model is a supported printer.

The Storage read lease names a private object by ID; Orca chooses the input
reader by filename extension. For STL the adapter supplies `plate.stl`, an
alias to the same leased file, without granting access to its parent.
For prepared 3MF the checked representation goes into `plate.3mf` in private
scratch. The original verified input remains the job's source of truth.

## Separate follow-ups

Keep the opt-in backend and its real CLI tests separate from release packaging
and UI. Packaging must prove the actual Workspace runtime, both native
architectures, complete notices and corresponding source before it ships.
Multi-plate and multi-material 3MF, retargeting, update discovery and the
user-facing offer remain open until proven. UI work uses only the approved
[#1161 frames](https://github.com/prism3d-app/prism3d/issues/1161#figma-frames)
and the project Figma workflow, in coordination with the shared viewport
[#1354](https://github.com/prism3d-app/prism3d/issues/1354). Neither viewport
adoption nor changes to the browser engine (#1168) are needed for this proof.
No first-increment PR should close #1161.
