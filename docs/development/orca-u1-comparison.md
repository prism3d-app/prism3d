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
Wasm-only CGAL rational-arc header patch or forced rounding mode.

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
