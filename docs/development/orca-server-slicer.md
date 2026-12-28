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

Native ARM64 proof: Debian 13 on Linux `7.2.12-orbstack-00394-gbecdd6130068`.
The release's direct ELF refused a malformed STL, then produced bounded G-code
with extrusion moves from an original 10 × 8 × 3 mm fixture. Both attempts
left scratch empty after their handles were dropped. The successful input was
an extensionless file with a fixture-owned `.stl` alias; Landlock was given
only the extensionless file. No launcher, seccomp or Landlock change was
needed. One untraced run reported `Memory` for the small box; two immediate
reruns passed. Reproduce and explain that intermittent result before treating
the runtime as supported. x86_64 has static ELF evidence only.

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

The default profile candidates come from `resources/profiles` in that same
source tree and release, not from a project, a user's desktop profile, a
remote profile service or PrintBuddy. Start with the Snapmaker U1 0.4 mm
machine, 0.20 mm Standard process and Generic PLA. Resolve and record every
inherited profile, its upstream path and digest, and the precise changes used
to disable hooks. Do not claim printer support until the effective settings
and toolpath are proven. Profiles which require prohibited hooks are
unsupported, not grounds to substitute another profile.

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

- Opt in; Workspace and Library still work without a binary or isolation.
  Reuse the existing `Engine<VerifiedInput>` and Projects release composition.
  A result records the pinned engine build; another version is not a retry.
- Check the requested maker, model, nozzle and Orca profile tuple against a
  small trusted catalog before accepting a plate. Reject unknown or incompatible
  tuples and unproven overrides. An embedded project target or config is
  never authority, nor can it supply CLI arguments, paths, scripts or hooks.
- Start with a single STL part. Pass the same verified bytes under a stable
  read lease. Support prepared 3MF only after proving that the chosen profiles
  control the result, embedded hooks and settings cannot execute, and plate
  geometry and material assignments are preserved. The server consumes whole
  prepared plates; it does not split a project, translate settings or substitute
  a different printer, profile or engine.
- Stream a regular, bounded result through the existing length and digest
  checks. Use fixed progress milestones if the CLI has no verified reporting
  channel; map only recognized diagnostics to typed failures or normalized
  messages. Unknown estimates can remain unknown. Do not expose raw tool
  output. Cancellation, resource failure and timeout discard partial work;
  a following valid job must still succeed.

The Storage read lease names a private object by ID; Orca chooses the
input reader by filename extension. A native adapter needs a trusted
encoding-specific name for that same leased file, not a browser filename
or an unbounded scratch copy. Prove that handoff without granting access to
the containing Storage directory.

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
