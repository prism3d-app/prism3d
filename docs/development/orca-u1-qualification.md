# Snapmaker U1 offline Orca qualification

The stock U1 tuple is **not qualified** for [#1161]. The current catalog
refuses its G-code templates and requires a one-element nozzle array;
the upstream machine has four 0.4 mm tools. The
[merged adapter proof](orca-server-slicer.md) and native Linux packaging
proof of `f4576213b10d512f705cb8c31ad7e9f7a23e0da7` are not printer profile
proofs. The separate source and notice audit at
`b94cf3dfe7b7e4a6cb3f044b7ab88039e98c9078` is not a profile review or
authorization to distribute the image.

## Pinned tuple

Use [`3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a`][source], the official
OrcaSlicer v2.5.5 source commit. The [source manifest][checksums] records
the exact paths relative to `resources/profiles` and the SHA-256 of all
twelve preset files. Each block is ordered root to leaf:

| Kind | Upstream chain |
| --- | --- |
| Machine | `fdm_klipper` → `fdm_toolchanger` → `fdm_U1` → `Snapmaker U1 (0.4 nozzle)` |
| Process | `fdm_process_U1` → `fdm_process_U1_common` → `fdm_process_U1_0.20` → `0.20 Standard @Snapmaker U1 (0.4 nozzle)` |
| Filament | Library `fdm_filament_common` → Library `fdm_filament_pla` → Library `Generic PLA @System` → Snapmaker `Generic PLA @U1 0.4 nozzle` |

`fdm_klipper` is the root; Snapmaker's separate `fdm_common` is not
inherited, and none of the twelve files declares `includes`. The vendor
and filament library indexes locate the presets, and
`Snapmaker/machine/Snapmaker U1.json` describes the model; none is a parent
in the three chains. Generic PLA is the requested compatible material, not
an assertion that the desktop selects it by default. The maintenance check
overlays declared JSON keys (a child replaces the whole value for a key).
This does not reproduce Orca's preset loader, built-in defaults,
normalization or tool/filament mapping. In particular, giving Orca just the
leaf files wouldn't prove anything about the missing parents: its
[CLI inheritance resolver][resolve] loads vendor manifests and the
filament library, which are not in the packaging candidate.

## What stock needs

- The machine **leaf** supplies start, end, before/after-layer and filament
  change templates, as well as a pause command. It overrides inherited
  templates; appending all ancestors' text would be wrong. The start logic
  selects and initializes tools, heats, homes, and branches for bed mesh,
  cleaning and other U1 firmware macros. The end logic handles firmware
  cleanup. Layer hooks include the extrusion reset, layer statistics and
  firmware timelapse/defect detection calls. The inherited filament start
  and end values are comments, but are nonempty and also refused today.
  Orca [evaluates these fields as templates][expand] and writes printer
  commands to G-code. It does not send them to a printer on this path.
- None of the preset chains declares `post_process` or `plugins`.
  A host-side post-processing script is different from a vendor G-code
  template: Orca's [option][post-process] describes commands run on the host.
  It stays forbidden even though the [call is commented out][cli-post] in
  the pinned CLI's ordinary slice branch. The leaf's `host_type` is an
  OctoPrint enum, not a host address or credentials. Vendor bed assets are
  metadata, not permission to read a supplied path.
- The process inherits `enable_prime_tower=1` from `fdm_process_U1_common`
  (already set in its root). The leaf sets its width to 30 mm and first
  layer to 0.25 mm, with 0.20 mm nominal layers from the common parent.
  Nothing in these chains sets `use_relative_e_distances`; the pinned
  [Orca default][relative] is `true` and the start template emits `M83`.
  Orca [requires relative extrusion when it generates the classic
  tower][tower-check]. With one filament, whether there is a physical
  [tower][tower-conditions] depends on the native mapping, timelapse and
  wrapping-detection configuration. Preserve the setting and prove the
  single-filament outcome, not a tower regardless of conditions.
- The leaf's before-layer template contains `G92 E0`. The [v2.5.5
  validation][reset] requires a reset in relative mode for non-Bambu
  Marlin, not for the U1's Klipper flavor; switching to absolute extrusion
  while retaining the U1 reset is itself invalid. Neither stripping the
  templates, forcing absolute extrusion, turning off the tower nor
  trimming the machine to one tool preserves this tuple.

## Local data-only evidence

[The Slicer-owned test][test] reads only the twelve pinned files as data.
It verifies their digests, checks each parent link, and proves the current
catalog rejects the tuple even after inheritance is overlaid. It checks the
template gate separately so the four-element nozzle check cannot hide a
regression there. It does not stage the presets to Orca or produce G-code.

On Linux, build with `cargo test --locked -p slicer-service --lib --no-run`.
Stage only the checksum manifest's JSON inputs under `/opt/orca-u1-profiles`
in an offline disposable container, preserving the paths and using a
read-only root filesystem, non-root UID and no host mounts or credentials.
Run the test executable reported by Cargo with
`--ignored --exact orca::preset::tests::u1::stock_u1_is_refused_by_the_current_catalog`.
No Orca executable or launcher is needed for this admission check.

The data-only test passed on native Linux arm64 (Apple Silicon/OrbStack,
Linux `7.3.7-orbstack`, cgroup v2, Debian 13, Rust 1.101.0). The other
15 Orca adapter unit tests passed in the same offline container. With just
the template check removed in a disposable Rust test build, the U1 test
failed at the machine template assertion as intended. No stock toolpath
was generated on arm64 or amd64.

## Positive proof after review

Review **one** release-selected, immutable tuple before writing a positive
trial. Pin the binary, complete source chains, exact flattened native
bytes and template fields by digest. Require independent review of any
revision. Compare the flattened settings against the pinned Orca resolver
in a separate offline reference trial with just the reviewed source scope:
check default bed, effective process and filament settings, and all four
same-diameter tools. Verify that it binds the selected filament to the
selected tool without substituting the inherited desktop material. Do not
promote a JSON overlay to a production resolver. If canonical resolution
needs more data, identify and pin that read-only closure or report the missing
dependency; do not load a desktop profile tree or give the child more
filesystem rights.

The threat is not just a host shell. An injected template could evaluate
config or environment data and leak it in the output, or emit unsafe
commands for a downstream printer. Orca's parser can [import `SLIC3R_`
environment variables][environment]. Keep the existing empty parent
environment and launcher-provided values only. Use an allowlist of the
exact stock fields and bytes, review placeholders and their types and
bounds, and fail closed on unknown inputs or changes. No request or 3MF may
supply templates, raw G-code, profile bytes, paths, host addresses,
credentials, plugins, commands, or CLI parameters. `from=system` is not
proof of trust. Never invoke host-side post-processing. Audit the
generated commands, macros and parameters as data; this is not proof of
firmware behavior or authority to transfer or start the output.

1. Extend the Rust Slicer offline proof only. Reuse the existing
   [`box_stl(3)` fixture][fixture] at its original placement and, once STL
   passes, the original translated [prepared 3MF geometry][prepared] from
   the adapter proof, without starting Projects or a job queue. Use fixed
   adapter arguments with no arrange, orient, overrides or external profile
   lookup. The direct pinned ELF must run through
   `Sandbox::probe` and the `Sandbox::run_prepared` path with the ordinary
   seccomp/Landlock policy. Use the existing non-root offline Linux
   envelope: no host mounts, credentials, network or helpers; two CPUs,
   private cgroup v2, 4 GiB memory, 256 MiB private `/run/slicer` tmpfs.
2. Parse the bounded settings/output and check exact tuple and version,
   selected tool and material, preserved position and positive deposition,
   first and nominal layers, relative extrusion and per-layer reset, plus
   the expected emitted start/end commands and conditional tower behavior.
   Check that no template failed or left unresolved placeholders. Record
   the per-run digest; compare parsed semantics, not volatile G-code header
   bytes across runs. A single-material fixture is not evidence of multi-tool
   transitions; any tool-change/multi-material proof stays separate.
3. Prove refusal of changed preset bytes, unknown tuples/overrides, and
   untrusted 3MF settings or embedded hooks. Try malformed geometry and
   then the valid fixture; assert typed failures, no partial results and
   scratch cleanup. Repeat the positive and negative trials on native
   Linux amd64 and native Linux arm64 (Apple Silicon is acceptable);
   record kernel, runtime and artifact digests. Do not use emulation or a Pi
   as qualification evidence.

If the vendor-template and exact U1 tool shape review isn't approved, keep
the U1 unsupported. A different real printer can be a separately reviewed
pilot, not a substitute for the U1 acceptance criterion. No profile,
production registration, printer operation, queue or deployment is
authorized by this checkpoint.

[#1161]: https://github.com/prism3d-app/prism3d/issues/1161
[source]: https://github.com/OrcaSlicer/OrcaSlicer/tree/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles
[checksums]: ../../apps/slicer/service/src/orca/preset/tests/u1.sha256
[test]: ../../apps/slicer/service/src/orca/preset/tests/u1.rs
[fixture]: ../../crates/test-support/src/slicer.rs
[prepared]: ../../apps/projects/service/src/slicing/tests/orca.rs
[resolve]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PresetBundle.cpp#L762-L890
[expand]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/GCode.cpp#L4411
[post-process]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PrintConfig.cpp#L6021-L6036
[cli-post]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/OrcaSlicer.cpp#L7301-L7302
[relative]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PrintConfig.cpp#L8657-L8666
[tower-check]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L2578-L2585
[tower-conditions]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L5273-L5292
[reset]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L2786-L2839
[environment]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PlaceholderParser.cpp#L197-L207
