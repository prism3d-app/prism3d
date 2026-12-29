# Snapmaker U1 offline Orca qualification

The adapter admits one stock U1 tuple for [#1161]. Projects registers it
only after verifying a [trusted Linux installation](../../deploy/alpha/deployment.md#server-slicing-requirements).
The hook-free catalog cannot claim the U1: the reviewed
upstream machine has G-code templates and four 0.4 mm tools. The
[merged adapter proof](orca-server-slicer.md) and native Linux packaging
proof of `f4576213b10d512f705cb8c31ad7e9f7a23e0da7` are not printer profile
proofs. The separate source and notice audit at
`b94cf3dfe7b7e4a6cb3f044b7ab88039e98c9078` is not a profile review or
authorization to distribute the image.

The [standalone WebAssembly experiment](orca-wasm-smoke.md) uses the same
profile sources. It is a separate build experiment, not browser qualification.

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
Stage only the checksum manifest's JSON inputs under `/opt/orca-proof/resources/profiles`
in an offline disposable container, preserving the paths and using a
read-only root filesystem, non-root UID and no host mounts or credentials.
Run the test executable reported by Cargo with
`--ignored --exact orca::preset::tests::u1::stock_u1_is_refused_by_the_current_catalog`.
No Orca executable or launcher is needed for this admission check.

The data-only test passed on native Linux arm64 (Apple Silicon/OrbStack,
Linux `7.3.7-orbstack`, cgroup v2, Debian 13, Rust 1.101.0). The other
15 Orca adapter unit tests passed in the same offline container. With just
the template check removed in a disposable Rust test build, the U1 test
failed at the machine template assertion as intended.

## Pinned native reference

The [Rust native reference][native-test] calls `Orca::probe_stock_u1` and
`Engine::slice` for the stock tuple without registering a release engine.
The prepared 3MF case uses the adapter's bounded `three_mf::stage` path; it
never hands the original ZIP to Orca.
Put the twelve unmodified presets and unmodified U1 model metadata in the
ELF's existing read-only `resources/profiles` subtree. The two *test*
indexes are projections of the same commit's vendor indexes. Pin their
bytes as well; the test rejects any additional files, including `.opc`
caches. No default material, prototype machine or external asset
is added to the closure.

| Upstream index | Full upstream SHA-256 |
| --- | --- |
| `Snapmaker.json` | `e9d6d36d1e1094387c553e5fb9825fb125d508579304181537795fef1171aa92` |
| `OrcaFilamentLibrary.json` | `25a037cfaf27f5796a55cd2117c7e9cf87faef9727c67d11349708b41e46ecdf` |

For each index, keep its top-level metadata unchanged. For every `*_list`,
keep just the entries whose `<vendor>/<sub_path>` is in the [source
manifest][checksums], plus `Snapmaker/machine/Snapmaker U1.json` in the
machine model list. Preserve list order and serialize with `jq -S` (sorted
object keys, standard indentation and final newline). The three additional
digests in the test cover these projections and the model JSON.

Build with `cargo build --locked -p slicer-service --bin slicer-launch`
and `cargo test --locked -p slicer-service --lib --no-run`. Put the
test binary at an executable path in the offline container, the launcher
at `/usr/local/bin/slicer-launch` and the direct binary and library closure
at `/opt/orca-proof`. Use the [same native sandbox
envelope](orca-server-slicer.md#proof-before-enablement): non-root UID
10001, default container seccomp, no new privileges, no network or host
mounts, a read-only root filesystem, private cgroup v2, two CPUs, 4 GiB
memory and the separate 256 MiB private `/run/slicer` tmpfs. Use a
separate private `/tmp` for the input. Run the two reference tests with
`--ignored --test-threads=1 orca::u1_reference:: --nocapture`.
The tests use the original [`box_stl(3)` fixture][fixture], a malformed
STL control, and the original translated [prepared 3MF geometry][prepared]
previously owned by the Projects proof. The 3MF control carries a fake
target and an embedded hook; preparation must reject the entire archive,
not strip fields and continue. Neither test starts Projects, a queue, or a
printer.

Two native distinctions matter:

- The source resolver preserves `default_bed_type=Textured PEI Plate`, but
  without a plate selection this bare CLI invocation exports
  `curr_bed_type=Cool Plate`. The [CLI bed-default path][bed-default] is
  separate from source inheritance. For the reference slice only, select
  `Textured PEI Plate` as a fixed CLI constant, checked against the
  resolved vendor default. This avoids using Generic PLA's 35 °C Cool Plate
  setting instead of its 55 °C textured-plate setting. It isn't a browser
  override or a change to a profile byte. Do not advertise stock U1 with
  the implicit CLI fallback.
- The settings export has one Generic PLA filament, four 0.4 mm nozzles,
  two 220 °C temperature entries for that filament's variants, relative E,
  and `enable_prime_tower=1`. During the single-filament slice,
  [Orca's native normalization][tower-normalize] turns the *effective*
  tower off, and the G-code reports `0`. The reference never
  passes a tower override. A profile input with `0` would fail the settings
  assertion, even if it produced a similar toolpath for this box.

The native arm64 reference passed on Apple Silicon/OrbStack, Linux
`7.3.7-orbstack`, cgroup v2, Debian 13 and Rust 1.101.0. After the malformed
STL stopped, the valid box produced a bounded Orca 2.5.5 toolpath: U1
start/end expanded, only tool 0 was selected, relative E was in effect,
and each of 15 layers reset E. The first layer was 0.25 mm and later
layers were 0.20 mm. The output had positive outer-wall extrusion at the
original box location, 55 °C bed heat, a bounded 4 × 4 mesh, and no tower
paths. Each attempt left scratch empty when its result handle was dropped.
Adding one newline to the pinned machine JSON made the test fail at the
digest check before the sandbox was probed.
The exact STL reference at `1a8143dcf939e4843dae2ce0825873a946a245f0`
passed on [native Linux amd64 RWX][amd64-stl]. The extended suite then
passed both tests on [native amd64 RWX][amd64-prepared], with Linux
`7.0.0-1021-aws`, private cgroup v2, Debian 13 and Rust 1.101.0.
The resolved-settings SHA-256 was identical on both architectures:
`58c34c7bc67d32819dd3e2f138b445f6a337145efd3caae0ea646afb29bb93bf`.

The prepared 3MF reference passed on both native architectures. The
vendor-settings archive returned `InvalidInput` from preparation,
before Orca could read an input. The valid archive was unchanged on
disk and produced a toolpath from the privately repacked geometry. The
output reported the exact U1 / Standard / Generic PLA tuple, preserved
the translated outer-wall deposition, and met the same bed, tool-0,
relative-E, layer, and tower checks as STL. Both runs used the same
original prepared 3MF SHA-256:
`40e8b8b96971606eaa9f556967bbb1de55693f99db7569a531ae3cc17d1a9a22`.

| Reference run | Toolpath SHA-256 |
| --- | --- |
| arm64 STL | `d22026ff531f352f0cca1fbff93232987617a8c08ce33167c9fefb51182f7af8` |
| amd64 STL | `64d65963d967783caa85f185d84453b58b7afdc5e68a43ab3e8893d1ea4321a4` |
| arm64 prepared 3MF | `7f09b893e730d6c250c7807501f40e0a0a060a92e437077cfb2977423c3942a5` |
| amd64 prepared 3MF | `5041b808a27a427b7896137c94cfdb55ca4c941c3557e72ed7f81d2c352922b9` |

Compare parsed settings and moves, not the whole toolpath digest across
runs. These are single-filament, tool-0 results, not multi-tool qualification.

### Template bindings in this fixture

The proof trusts only the exact machine and inherited filament template
bytes in the pinned sources. The CLI export must preserve all six stock
machine template fields. The values below are bounded by the immutable
tuple, the single fixed mesh and slicer state, not by request strings:

| Fields | Bindings |
| --- | --- |
| `machine_start_gcode` | `initial_extruder` selects tool 0; `nozzle_temperature`, `nozzle_temperature_initial_layer`, `bed_temperature_initial_layer_single`, and `min_vitrification_temperature` come from Generic PLA and the selected bed. `curr_bed_type` selects one of two literal mesh branches. `adaptive_bed_mesh_min`, `adaptive_bed_mesh_max`, `bed_mesh_probe_count`, and `bed_mesh_algo` come from the fixture hull clamped to the machine's 3–267 mm mesh range. `total_layer_count` is computed by Orca. |
| `before_layer_change_gcode`, `layer_change_gcode` | `layer_z`, `layer_num` and `total_layer_count` come from the fixed box's layer plan. They are emitted as numbers, not commands. |
| `machine_end_gcode` | `layer_num`, `max_layer_z`, `print_sequence`, `max_print_height` and `z_offset` come from the plan and machine. The `move_z` park calculation is guarded by by-object mode, which this by-layer process does not take. `size(filament_type)` guards additional indices; for this fixture only `nozzle_volume_type[filament_map[0]-1]` applies and emits the literal `standard`. |
| `change_filament_gcode` | `previous_extruder`, `next_extruder`, `initial_tool` and `initial_extruder` refer to slicer tool state. `layer_num`, `max_layer_z`, `max_print_height`, `position[2]`, `z_offset`, `print_sequence` and `travel_speed` come from the bounded plan and writer state. `first_layer_temperature`, `temperature` and `filament_type` are pinned filament arrays. The template can update internal Z and emit a tool-change sequence; this single-tool proof does not qualify transitions to other tools. |
| Pause and inherited filament start/end | Pause is a literal, and the filament start/end fields are comments with no placeholders. |

### Stock admission boundary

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

`Orca::probe_stock_u1` checks the complete runtime and profile inputs
before making the tuple available. Only the known x86_64 or ARM64 ELF,
system loader and private library closure may run. Their aggregate
checksum is computed over the package candidate's path-sorted SHA-256
inventory, with the loader's absolute path and the private files' paths
relative to the runtime root. The read-only installation and its
ancestors must be root-owned and not group- or world-writable. No symlinks
inside the runtime tree, extra profiles, preset caches or plugins are
allowed. The source file digests cover the complete templates and stock
four-tool shape. The adapter lets the pinned ELF resolve those files
directly; it does not flatten profiles by implementing Orca's resolver.

The admitted request is `other` / `Snapmaker U1` / 400 microns with the
exact machine, Standard process and one Generic PLA profile named above,
and no overrides. The adapter passes the exact stock Textured PEI bed as
a fixed native argument. A substituted setting reported by Orca fails
the attempt. Runtime, profile or bed changes also change the admission
version; replay does not silently switch builds. Other profiles, tool
transitions and multi-material input remain outside this admission rule.

Projects probes this installation in its background Slicer task; Library
does not wait for verification. The Projects owner proof runs the same
discovery path, submits a prepared 3MF through the private API, verifies
the result, and proves that disabling Orca leaves Library available.
Redistribution and any printer or queue operation are separate decisions.

The editor reads the catalog from `GET /api/slicer/profiles`. The catalog
offers the same admitted target, native settings and runtime version that
the adapter uses, not a browser-maintained list of vendor profiles. The
editor prepares the selected plate from checked geometry, not by passing
through the original archive or its embedded settings.

If a result's engine and exact version match an offer with the
`orca_u1_deposition` projection, the preview worker can draw the model's
deposited segments. The native U1 output reasserts millimeters, absolute XYZ
and relative extrusion after startup, before the model section. Preview
skips machine startup, purge, calibration and shutdown and refuses an
unrecognized command in the model section. It does not interpret firmware
macros or rewrite the download. The generic Library G-code preview remains
strict, regardless of what a file calls itself.

### Packaged editor check

Run the same [browser scenario](../../e2e/slicer-orca.release.ts) in
standalone Workspace and bundled Workshop. It uses the packaged Host and
Projects, confirms an upload in the editor, and runs the real Orca worker
for an STL and a plain 3MF. It compares the downloaded G-code to the
job's recorded checksum and checks that the preview draws the model, not
the startup purge. It also opens a plain 3MF from an exact Library
revision and saves its sliced output in that project. The saved original
must match the job download byte for byte, and the source model must
remain unchanged. Projects keeps the recipe on the new revision, not in
the temporary job database. The authorized `server-slice` revision
endpoint reads that recipe without loading the full settings into the
Library file list. A missing native profile fails the test instead of
falling back to a mock. For device files, the scenario saves an STL and its
result in a new Library project, then adds a plain 3MF and its result to that
project. It checks that dismissing the chooser performs no write and that a
single confirmed save preserves the original bytes and links the result to
that exact source revision. Only the source file is in the save upload; the
server publishes the result directly from the private slice job.

The same scenario re-slices the unchanged Library model and checks that
comparison opens before appending an exact parent revision. A real two-plate
3MF then proves that switching plates retains both results, the ZIP preserves
both output files, and one Library save links both revisions to one original.
That fixture uses only a bed outline and plate membership as layout metadata.
The editor consumes those locally, uploads only one plate's geometry, and
continues to refuse sidecars that carry native slicing settings or special
part roles.

Follow the [local image build recipe](orca-packaged-editor.md) for the
current release and the qualified pinned Orca runtime and stock profiles.
The disposable sandboxes
require a new `prism3d-e2e-images-*` build project containing `<project>-projects`
for that candidate, plus the matching `<project>-identity-host` for Workspace
and `<project>-prism3d`, `<project>-workshop-schema` and `<project>-mocks`
for Workshop. Do not use a remote tag as the test image. With `images` set
to that unique local build project, run:

```sh
PRISM3D_E2E_COMPOSED_IMAGE_PROJECT="$images" python3 -B -m tools.e2e.sandbox orca-workspace
PRISM3D_E2E_COMPOSED_IMAGE_PROJECT="$images" python3 -B -m tools.e2e.sandbox orca-workshop
```

The proof overlay makes the Projects root read-only and keeps `/run/slicer`
private and size-limited. The runner creates fresh databases and a new
loopback endpoint each time, cleans up its own containers, and leaves
the source image tags for the person who built them. The ordinary browser
sandboxes still use the standard Projects image.

[#1161]: https://github.com/prism3d-app/prism3d/issues/1161
[source]: https://github.com/OrcaSlicer/OrcaSlicer/tree/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles
[checksums]: ../../apps/slicer/service/src/orca/stock/u1.sha256
[test]: ../../apps/slicer/service/src/orca/preset/tests/u1.rs
[native-test]: ../../apps/slicer/service/src/orca/u1_reference.rs
[fixture]: ../../crates/test-support/src/slicer.rs
[prepared]: ../../crates/test-support/src/slicer.rs
[amd64-stl]: https://cloud.rwx.com/prism3d/runs/01a2bea4760d77aeb366b031eef3e6f6
[amd64-prepared]: https://cloud.rwx.com/prism3d/runs/01a2beaadce47ce49ff96548891f6e75
[resolve]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PresetBundle.cpp#L762-L890
[expand]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/GCode.cpp#L4411
[post-process]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PrintConfig.cpp#L6021-L6036
[cli-post]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/OrcaSlicer.cpp#L7301-L7302
[relative]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PrintConfig.cpp#L8657-L8666
[tower-check]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L2578-L2585
[tower-conditions]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L5273-L5292
[tower-normalize]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PrintConfig.cpp#L10514-L10543
[bed-default]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/OrcaSlicer.cpp#L3374-L3393
[reset]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/Print.cpp#L2786-L2839
[environment]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/src/libslic3r/PlaceholderParser.cpp#L197-L207
