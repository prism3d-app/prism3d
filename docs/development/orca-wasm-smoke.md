# Pinned Orca U1 test inputs

[Prism3D Slicer owns the experimental builds][ownership]. Use its
[frozen OrcaSlicer 2.5.5 recipe][recipe] at
`ca672aa88f25db5adbd1d2216c4c9483826c7f2f`, not a moving branch or a
downloaded engine. The app's [Chromium proof](orca-browser-proof.md)
consumes local files only. Neither normal builds nor tests fetch the
recipe or look for another checkout.

**Do not enable or distribute this build.** The [stock U1 no-go][no-go]
stands: even with the same settings, toolpaths diverged, large jobs timed
out and Firefox lacked 3D preview in the test container. This is neither
Snapmaker Orca nor the [optional server CLI](orca-server-slicer.md).

## Export from source

Start at the root of a clean Prism3D checkout. Use Git, tar, `shasum`,
Python 3.11.4+, Bun 1.4.4, Node 24 and native Linux ARM64 Docker with
Buildx and Compose (for example an ARM64 VM with 16 GiB on Apple Silicon).
The app sandbox also needs Linux amd64 browser support and the resource
measurements need cgroup v2. Do not emulate the native slicer.

These explicit steps need network access for source, locked dependencies
and pinned container images. They extract just the pinned build context;
no sibling working tree, workshop configuration or engine install is needed.
Use fresh destination directories and stop on any failure.

```sh
set -eu
bun install --frozen-lockfile
pin=ca672aa88f25db5adbd1d2216c4c9483826c7f2f
src=target/orca-input
mkdir -p target
mkdir "$src"
git init --bare "$src/repo.git"
git -C "$src/repo.git" fetch --depth=1 https://github.com/prism3d-app/prism3d-slicer.git "$pin"
git -C "$src/repo.git" archive "$pin" engines/orca > "$src/orca.tar"
tar -xf "$src/orca.tar" -C "$src"
engine="$src/engines/orca"
cmp "$engine/u1.sha256" apps/slicer/service/src/orca/stock/u1.sha256
docker buildx build --platform linux/arm64 --target browser \
  --output type=local,dest=target/orca-browser "$engine"
(cd target/orca-browser && shasum -a 256 -c ../../e2e/apps/slicer/orca/browser.sha256)
```

Stock alone suffices for the [worker proof](orca-browser-proof.md#run).
For [measurements](orca-browser-limits.md#reproduce) at both layer heights,
also export the fine worker:

```sh
set -eu
engine=target/orca-input/engines/orca
docker buildx build --platform linux/arm64 --target browser-fine \
  --output type=local,dest=target/orca-browser-fine "$engine"
(cd target/orca-browser-fine && shasum -a 256 -c ../../e2e/apps/slicer/orca/browser-fine.sha256)
```

For the [native comparison](orca-u1-comparison.md#reproduce), export the
reference evidence alongside stock:

```sh
set -eu
engine=target/orca-input/engines/orca
docker buildx build --platform linux/arm64 --target comparison --no-cache-filter native \
  --output type=local,dest=target/orca-native "$engine"
python3 -B "$engine/native/verify.py" target/orca-native
```

`--no-cache-filter native` reruns both placements. Use `--no-cache`
instead for a cold build. The [standalone checks][exports] verify the
native executable before use and both exported meshes, settings, effective
configurations and ordered command streams. The app reads only the exports:
`browser.mjs` and `browser.wasm` per variant, and `native.sha256` plus
`original` and `moved` `.stl`, `.json` and `.gcode` files for comparison.
Keep the app locks in source control, **not** alongside the supplied bytes.
Never refresh them to resolve a mismatch. Do not commit the outputs.
After testing, remove only your own `target/orca-input`, `target/orca-browser`,
`target/orca-browser-fine`, `target/orca-native` and `target/orca-page`.

## Provenance and attribution

The [Node smoke][smoke] and [source-offer rehearsal][offer] live with
the build. The original [Prism3D proof by Maxwell Burdick][proof] is
AGPL-3.0-or-later. Keep OrcaSlicer's AGPL-3.0 license and ancestry notices,
the Muon3D port's attribution (© 2026 Muon 3D Technologies Limited,
AGPL-3.0), `NOTICE` and third-party notices, including the serial shim's
OrcaWasm ancestry (Oskar Drozda and contributors, AGPL-3.0). See the
[pinned sources and patch inventory][patches] and [license inventory][licenses].
Reproduction is not clearance for redistribution of code, presets or assets.

[ownership]: https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/ecosystem.md#where-the-slicing-experiment-runs
[recipe]: https://github.com/prism3d-app/prism3d-slicer/tree/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/engines/orca
[no-go]: https://github.com/prism3d-app/prism3d-slicer/issues/14
[exports]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md#retaining-the-exports
[smoke]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md
[offer]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-source-offer.md
[proof]: https://github.com/prism3d-app/prism3d/pull/1638
[patches]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md#port-review-and-patch-inventory
[licenses]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md#license-inventory-not-redistribution-clearance
