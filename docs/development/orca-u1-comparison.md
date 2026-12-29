# Compare the stock U1 browser and native cores

[#1590](https://github.com/prism3d-app/prism3d/issues/1590) checks a
specific risk: does the serial wasm32 build change the stock U1 toolpath
relative to the same C++ slicing core built for Linux arm64? This is not a
second server executor or a printer-safety test. Only synthetic geometry
enters either process. Never print the output.

## Reproduce

Use native Linux arm64 Docker (including an arm64 VM on Apple Silicon),
not an emulated native slicer. From a disposable checkout at the repository
root:

```sh
bun install --frozen-lockfile
docker build --platform linux/arm64 --progress=plain \
  -f tools/ci/orca_wasm/Dockerfile --target browser \
  --output type=local,dest=target/orca-browser .
docker build --platform linux/arm64 --progress=plain \
  -f tools/ci/orca_wasm/Dockerfile --target comparison \
  --output type=local,dest=target/orca-native .
python3 -B -m tools.e2e.sandbox orca-browser \
  --config apps/slicer/orca/comparison.config.ts --reporter=list
```

Check each exit status. Use fresh target folders. BuildKit caches the
native slice step too; use `--no-cache-filter native` to rerun just the
reference, `--no-cache` for a full rebuild. A missing native output is a
failed test, not permission to compare two browser results. Playwright
uses the [same offline Chromium fixture](orca-browser-proof.md) and
includes the original refusal and cancellation tests. The files below
`target/orca-native` are read by the test runner, **not** the page.

## Reference boundary

The [Dockerfile](../../tools/ci/orca_wasm/Dockerfile) starts both targets
from the same verified inputs, not matching version strings. The upstream
tree is [OrcaSlicer 2.5.5 at `3c88cf76`](https://github.com/OrcaSlicer/OrcaSlicer/tree/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a).
The [source and license inventory](orca-wasm-smoke.md#port-review-and-patch-inventory)
and [12 preset paths, model metadata and two projected indexes](../../apps/slicer/service/src/orca/stock/u1.sha256)
apply to both. The browser module and generated host glue must match the
[browser lock](../../tools/ci/orca_wasm/browser.sha256).

The native branch rebuilds the dependencies into a separate prefix. It
uses the pinned image's Clang 24 targeting `aarch64-linux-gnu`, libstdc++,
and GCC 13 for zlib, libpng and Expat. No Emscripten objects are linked.
The [dependency change](../../tools/ci/orca_wasm/native/dependencies.patch)
switches the port's CMake invocations to the native compiler and omits
Wasm flags. The [native configuration](../../tools/ci/orca_wasm/native/CMakeLists.txt)
uses C++17, `-O2`, signed char and no fused multiply-add contraction. It
keeps the serial scheduler, headless stubs and Arachne cast, but not the
Wasm-only CGAL rational-arc header patch or forced rounding mode. The
native linker retains `NSVGUtils`; the test provides the implementation
from Orca's bundled NanoSVG header, not an SVG input path.

The [reference](../../tools/ci/orca_wasm/native/reference.cpp) writes a
known box in bed coordinates and runs `load_stl`, `Print::apply`,
`validate`, `process` and `export_gcode` directly. It doesn't call the
worker's `run_slice`, parse the browser's result or use its 3MF transform.
It uses the source resolver and configuration helper in common, so also
check against the [independent CLI expectations](orca-u1-qualification.md#pinned-native-reference).
This cannot exclude a shared configuration bug. The packaged CLI and
launcher sandbox tests remain separate and unchanged.

The STL must match the original native input byte for byte. For 3MF the
browser bakes the +30 mm transform into a prepared part; the native test
constructs the expected translated geometry independently. Neither passes
an untrusted project to the slicer. The comparison starts at the placed
mesh, not the ZIP reader. The native runs have separate processes, no
network, a non-root UID, private temporary storage and a 60-second deadline.

## Outcome: do not qualify this build

For [prism3d-slicer#14](https://github.com/prism3d-app/prism3d-slicer/issues/14),
**no-go for enabling this engine**. The [resource trials](orca-browser-limits.md)
also found a 60-second timeout for a 201,684-byte mesh at both tested layer
heights and unavailable 3D rendering in the Firefox container. Browser
execution is possible, but the [headless platform](https://github.com/prism3d-app/prism3d-slicer/issues/4)
must not advertise a qualified U1 target on this evidence. The trial does
not satisfy [Beta acceptance](https://github.com/prism3d-app/prism3d-slicer/issues/5).

Both builds select Textured PEI (55 °C), retain four 0.4 mm nozzles and
one Generic PLA filament, select tool 0, and use relative extrusion. The
resolved profile requests the tower, while both emitted configurations
report it disabled for this one-filament job. Both expand `PRINT_START`
and `PRINT_END`, and the 4 × 4 mesh envelope moves with the object.
The first layer is 0.25 mm and the other 14 are 0.20 mm, ending at Z 3.05.
The 0.4 mm internal bridge annotation on layer 11 isn't a new layer.
Both estimate 91.97 mm / 0.27 g of filament, 1m 30s total and 24s for
the first layer.

**These checks alone would miss a toolpath change.** In both placements
the first different command is a feed of 2,719 mm/min natively versus
2,720 in the worker. On layer 1 the native bottom surface starts at
(41.993, 28.921) on the original box; the worker starts at (41.079, 28.007)
and traverses the first diagonal in the opposite direction. The endpoints
of the short connecting strokes differ too. Those differences propagate
into the following wipe and travel. There are further changes in solid
infill and bridge paths. These are **not** just header timestamps or
formatting. The cause is not established. Do not accept a general distance
or speed tolerance that makes this example pass.

The reference is a headless core with the same bridge configuration
helper, not an independent rebuild of the full release CLI. Its settings
export hashes to `b92e016e83cf40512c19340e0eb6d49621ef4c2334b243f9dda462658f6e4f06`,
not [the previously recorded CLI export](orca-u1-qualification.md#pinned-native-reference).
Matching selected fields does not settle that separate discrepancy.
Before qualifying a package, compare the full CLI export, trace the first
divergent path choice and its cooling/feed consequences, and reproduce a
fix or document why an independently reviewed behavior difference is safe.
No supported engine, release or permission to print follows from this proof.

### Reproducing the refusal is the test

The [comparison](../../e2e/apps/slicer/orca/comparison.proof.ts) reports
`blocked` for both placements. A passing scenario means that the **same
refusal** was reproduced, not that the browser is qualified. A positive
control compares an unchanged plan to itself. The negative controls change
the bed, remove a layer, insert `M112`, raise the hot-end temperature and
alter a feed. These are in-memory edits, never sent to a device.

The test requires all 108 input floats to match, identical effective
configuration lines, identical segment counts per role and layer, and
identical reported estimates. It checks tool 0, `M83`, per-layer resets,
plate temperature, mesh bounds, template calls and shutdown independently.
The expected outer-wall centreline is 0.21 mm inside the box. The
independent dimension check allows less than 0.05 mm for line width and
printed coordinates; layer Z allows less than 0.00005 mm for float32
preview coordinates. Neither tolerance excuses command differences.

For the verdict, compare every command in order after removing comments
and surrounding whitespace, including startup, travel, display progress
and shutdown. There is no numeric allowance on commands, feed or
extrusion. Separately align the `G1` records by index within each layer,
including feed-only, retraction and travel records. The following counts
are differences in the explicit XYZ words and relative E values, **not**
distances between nearest lines. The same six layers differed in both
placements; both outputs had 1,252 `G1` records from the first layer onward.

| Layer | Different XYZ records | Different E records | Largest feed difference (mm/min) |
| ---: | ---: | ---: | ---: |
| 1 | 37 | 10 | 1 |
| 2 | 26 | 0 | 0 |
| 3 | 41 | 10 | 4 |
| 11 | 41 | 10 | 2 |
| 12 | 26 | 0 | 0 |
| 13 | 41 | 10 | 4 |

### Evidence for [prism3d-slicer#7](https://github.com/prism3d-app/prism3d-slicer/issues/7)

Chromium 161.0.8219.4, Playwright 1.66.1, serial wasm32 without isolation
and native Linux arm64 on OrbStack. The reference ELF SHA-256 was
`c385753ce3100837399cc0fa8b3b52f2b84dd26f5126093dcd0eefd74594848f`.
All four outputs had effective configuration SHA-256
`5bf488a4e58b6a34517fe9d023510bb5cdc25f3749d418ebff8bf079513bef8d`
(lines inside the config markers joined by LF). The tests pin each
command stream separately to detect additional changes after the first
mismatch. The Playwright JSON attachments record input, build and output
identities, bounds, feeds, estimates, per-role counts and the verdict.

| Sample SHA-256 | Original STL | Translated 3MF |
| --- | --- | --- |
| Browser input | `6492ede3e3540b7cbcb50d44c4c332e7249fdb2dd914b11ed0361eb61c433cd3` | `8198897d8685779dd051298f465ea2c9fdff254196d586daa4c7117dd15d2a6d` |
| Native STL | `6492ede3e3540b7cbcb50d44c4c332e7249fdb2dd914b11ed0361eb61c433cd3` | `e29c854f4635a1cbbf0d3ff630d7562cd2f7919977bb9ffb4113cd2d36cf2437` |
| Native G-code | `176be3138c4e5165103401d20500f8bf032120d356aa7bcc5f6d8276451f8d55` | `a30f011fb800d6ab43eba2e36bc2e71aa7d57e6105e8594135c4bcbb7c70f705` |
| Browser G-code | `d325f0b5012a3502b0ee8d851b79c4f35a523eff885a092853d52fcb484cc71b` | `7ee4d59ee225daec61c6cd9070683c8496459cd9af036b320cb8b723cd4fc4cf` |

Raw G-code digests are examples, not golden values. Two trials per
placement and target differed within each target only in the generated
timestamp. Across targets the command differences above remained. Neither
the negative controls nor matched file sizes are a general safety check.
