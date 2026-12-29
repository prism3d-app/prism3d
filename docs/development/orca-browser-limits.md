# Measuring the local Orca worker

[#1591](https://github.com/prism3d-app/prism3d/issues/1591) exercises the
[stock U1 proof](orca-browser-proof.md), not a Store package, supported
printer or new app feature. Use synthetic files only. Never print the output.

**Keep this a local experiment.** The small boxes and short knurl produced
toolpaths. The 201,684-byte plate hit the worker deadline at both layer
heights. Neither a generic failure nor a small input predicts a safe job
size, and a successful slice doesn't guarantee a working 3D view.

## Reproduce

From the repository root, on the [arm64 build host](orca-wasm-smoke.md):

```sh
bun install --frozen-lockfile
docker build --platform linux/arm64 --progress=plain \
  -f tools/ci/orca_wasm/Dockerfile --target browser \
  --output type=local,dest=target/orca-browser .
python3 -B -m tools.e2e.sandbox orca-browser --reporter=list
python3 -B -m tools.e2e.sandbox orca-browser \
  --config apps/slicer/orca/measurements.config.ts --reporter=list
```

For the **sensitivity test only**, build the second target separately:

```sh
docker build --platform linux/arm64 --progress=plain \
  -f tools/ci/orca_wasm/Dockerfile --target browser-fine \
  --output type=local,dest=target/orca-browser-fine .
PRISM3D_ORCA_FINE=1 python3 -B -m tools.e2e.sandbox orca-browser \
  --config apps/slicer/orca/measurements.config.ts --project=chromium --reporter=list \
  -g 'isolation=false|large plate|single knurl|two plates'
```

The [extra stage](../../tools/ci/orca_wasm/Dockerfile) starts from the
verified stock worker. It overrides only the resolved `layer_height` to
0.10 mm before validation, **not** the initial layer or embedded presets.
The preset name is still 0.20 Standard; this is not another qualified
profile. The [separate lock](../../tools/ci/orca_wasm/browser-fine.sha256)
is checked at export and bundling. Drop the override with this test once
there is a settings adapter. Neither invocation uses a local browser or a
Workshop stack. Delete only your own `target/orca-browser`,
`target/orca-browser-fine` and `target/orca-page` outputs when finished.

## What is counted

- The [measurements](../../e2e/apps/slicer/orca/measurements.proof.ts)
  run the [pinned Linux amd64 browser container](../../e2e/screenshots.yaml).
  Navigation includes loading and parsing the inline engine bundle, not
  launching the browser. First and repeat jobs share a tab, **not** a worker,
  Wasm instance or MEMFS. A new context does not flush OS or compiler caches.
- The [editor fixture](../../e2e/apps/slicer/orca/editor.ts) opens the
  synthetic file with Slicer's real `OpenModel` worker, asks for a plate
  projection and draws it with the shared viewport and plate grid. That
  session and view stay alive during slicing and preview. This measures
  the geometry path, not the entire app shell, editor controls or persistence.
  Snapshot preparation and the original proof's independent input check
  are separate from editor open.
- Worker load includes base64 decoding, instantiation and copying the
  triangles, not starting the worker. Slice is the synchronous `_slice`
  call including export. Preview starts at receipt of the result, including
  parsing, `ToolpathPreview` and creating the download URL. Total starts
  at the Slice click. Editor and preview end after a paint opportunity,
  not GPU completion. The longest gap between page animation callbacks,
  including the first interval, covers the entire job through preview.
- `HEAPU8.byteLength` at return is the high-water linear memory **capacity**
  because it can grow but not shrink. It is neither used bytes nor resident
  memory. No final reading exists after forced termination. The cgroup v2
  `memory.current` and `memory.peak` readings include browser processes,
  workers, Playwright server, caches and sampling overhead. Peak accumulates
  over the **whole sandbox**. Run a single project and `-g` scenario for an
  independent high-water mark. Closing a worker does not force garbage
  collection or guarantee an immediate drop in the container reading.

## Inputs

The [stock fixtures](../../e2e/slicer-orca-model.ts) are the 10 × 8 × 3 mm
STL and one two-plate 3MF (3 and 4 mm high boxes). Each selected plate is
prepared and checked separately. The proof discards the previous preview
and link on selection; this is not sibling result storage or parallel slicing.

The [larger STL](../../e2e/apps/slicer/orca/knurls.ts) reuses the
[large plate trial's](https://github.com/prism3d-app/prism3d/issues/1161#issuecomment-8136175959)
112 sides, alternating 29/30 mm radii, 140 mm height and nine copies.
It has 4,032 triangles and 201,684 bytes. Here they are nine disconnected
shells in one mesh on a U1 bed, **not** separate objects on the native
trial's 200 mm bed. No native timing or memory figure is a browser result.

## Measurements

Playwright 1.66.1 in OrbStack on Apple Silicon, Linux amd64 browser on
arm64, with other Docker builds contending for CPU and memory. This is a
stress observation, **not** a desktop speed estimate, a minimum RAM
recommendation or a benchmark comparing browsers. Decimal MB below.

Chromium 161.0.8219.4, stock STL, no isolation. Navigation took 0.94 s
(the measurement build's JS alone was 14.78 MB). Editor open through
plate draw took 232 ms, preparation 11 ms and independent checking
10 ms. The page held 432 bytes of positions, 576 bytes of editor draw
arrays including the grid and 13,776 bytes of preview line positions.
Each job produced 15 layers, 84,063 G-code bytes and a 256 MiB linear
memory reading.

| Job in one tab | Load s | Slice s | Preview s | Total s | Frames | Worst gap s | Current / peak MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Page ready | | | | | | | 818 / 849 |
| Editor + snapshot | | | | | | | 853 / 853 |
| First | 0.799 | 0.950 | 0.228 | 2.114 | 116 | 0.188 | 1,018 / 2,015 |
| Repeat | 0.708 | 1.053 | 0.125 | 2.122 | 123 | 0.076 | 1,063 / 2,130 |
| Repeat | 1.213 | 1.002 | 0.099 | 2.487 | 147 | 0.052 | 1,015 / 2,130 |
| Tab closed | | | | | | | 677 / 2,130 |

The page continued to produce frames but was **not** continuously
responsive. Playwright observed just the editor worker after each slice.
Container readings do not establish a leak or its absence. In an earlier
run with heavier contention and before moving the editor canvas below the
controls, the same three jobs took 39.19, 34.42 and 25.36 s and the worst
frame gap was 6.95 s. Do not assume repeat jobs will be fast.

With COOP/COEP, Chromium reported `crossOriginIsolated` and
`SharedArrayBuffer` availability (both false without the headers).
Memory64 validation succeeded in both cases. All three isolated jobs
returned the same layer and byte counts, taking 2.25, 2.05 and 1.90 s
through preview. Worst frame gaps were 202, 106 and 61 ms. The run's
peak reached 2,139 MB; after closing that tab it read 689 MB current.
This is not evidence of an isolation speedup.

The other two pinned browsers ran next in that sandbox, Firefox first.
Both completed three jobs per mode with the same 15 layers, 84,063 bytes
and 256 MiB capacity. Both exposed `SharedArrayBuffer` only with isolation
and accepted the memory64 probe in either mode.

| Browser | Isolated | Page s | Editor s | First / repeats s | Worst gap s | After close / peak MB |
| --- | --- | ---: | ---: | --- | ---: | ---: |
| Firefox 162.0.1 | No | 2.39 | 0.20 | 1.31 / 1.06 / 1.01 | 0.18 | 1,752 / 2,139 |
| Firefox 162.0.1 | Yes | 1.54 | 0.14 | 1.42 / 0.90 / 0.91 | 0.18 | 1,700 / 2,139 |
| WebKit 27.2 | No | 1.26 | 0.72 | 1.59 / 1.26 / 1.17 | 0.17 | 2,262 / 2,365 |
| WebKit 27.2 | Yes | 1.87 | 0.23 | 1.55 / 1.19 / 1.24 | 0.16 | 2,284 / 2,527 |

Firefox reported **3D preview is unavailable** in both editor and preview
in both modes despite a populated toolpath and layer control. Its times
therefore exclude successful 3D rendering. Firefox also logged a blocked
implicit favicon under the fixture's
`default-src 'none'`. Chromium and WebKit showed no viewport warning.
No test here verifies final GPU pixels, Safari on macOS or native Firefox
on the host.

On the same stock build in Chromium without isolation:

- A **single 1 mm tall knurl** (448 triangles, 22,484 bytes) produced a
  5-layer, 184,132-byte result with 86,760 bytes of preview line positions.
  Editor draw took 230 ms, preparation 24 ms, check 92 ms, worker load
  783 ms, slice 1.36 s, preview 240 ms, total job 2.55 s. Longest gap
  201 ms; linear capacity still 256 MiB.
- **Nine 140 mm knurls** opened and drew in 386 ms. Preparation took 25 ms,
  checking 94 ms. The proof stopped at 15% progress on the 60 s deadline
  (60.025 s through the final frame, 3,603 frames, longest gap 32 ms).
  No output, preview or download. The next box completed in 1.37 s.
  The sandbox high-water mark was still 2,139 MB; this does **not** give
  the large job's own peak or prove an out-of-memory failure.
- **Two plates in one 3MF**, one editor worker: first open/draw 349 ms,
  then 28 ms to redraw plate 2. Preparing the snapshots took 88 / 98 ms,
  checking them 143 / 91 ms. The two engine jobs took 2.81 / 1.91 s
  (slice 1.51 / 0.99 s; preview 303 / 98 ms; worst gap 233 / 68 ms).
  They produced 15 / 20 layers, 84,063 / 95,170 G-code bytes, 13,776 /
  16,776 line bytes. Linear capacity was 256 MiB each, current container
  memory 995 / 1,036 MB after preview.

### Finer layers

In a separate Chromium sandbox without isolation, outer-wall Z started at
0.25 and 0.35 mm. The 3 mm STL produced **28 layers**, not 30. Its G-code
grew to 118,118 bytes and preview line positions to 25,152 bytes. Page load
took 1.12 s, editor open/draw 207 ms, preparation 10 ms and checking 11 ms.
All completed jobs still reported 256 MiB of linear capacity.

| Job | Load ms | Slice ms | Preview ms | Total ms | Worst gap ms | Current / peak MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First | 717 | 1,294 | 195 | 2,349 | 157 | 781 / 1,796 |
| Repeat | 489 | 843 | 118 | 1,597 | 68 | 783 / 1,897 |
| Repeat | 445 | 993 | 79 | 1,664 | 48 | 821 / 1,897 |
| Tab closed | | | | | | 487 / 1,897 |
| 1 mm knurl | 1,535 | 2,163 | 351 | 4,310 | 267 | 823 / 1,897 |
| Nine 140 mm knurls | — | Timed out | — | 60,030 | 25 | 961 / 1,897 |
| Next box | 206 | 690 | 167 | 1,238 | 125 | 1,035 / 1,897 |
| 3MF plate 1 | 709 | 939 | 215 | 2,019 | 173 | 843 / 1,897 |
| 3MF plate 2 | 955 | 1,562 | 185 | 3,062 | 111 | 795 / 1,902 |

The short knurl returned 9 layers, 282,008 G-code bytes and 167,928 line
bytes. The large plate again timed out at 15%, with no result. Its editor
draw took 317 ms, preparation 11 ms and check 60 ms. The two 3MF plates
returned 28 and 38 layers (118,118 and 139,988 bytes). The measurements do
not isolate the effect of the setting on CPU time from changes in host load.

## Interpreting failures

- A 1 MiB file, 4 MiB expanded 3MF and 20,000 triangles are input
  **guards**, not a promise that these inputs can be sliced. The 512 KiB
  result check happens **after** export to private MEMFS; it does not cap
  peak scratch space. The fixed worker deadline is 60 seconds. Neither
  the model size nor a generic failure identifies which resource ran out.
- The [pressure probe](../../e2e/apps/slicer/orca/pressure.ts) deliberately
  requests growth by 4,097 pages immediately after instantiating the real
  4,096-page module. This exceeds its 8,192-page limit by one. Chromium
  raised `RangeError` at 256 MiB; the worker stopped and no stale preview
  or download was left. A new attempt on the same mesh returned 15 layers.
  This probes a deterministic allocation refusal, **not** machine exhaustion,
  a renderer OOM kill, or recovery from loss of the entire browser process.
- Terminating a busy worker directly, without a cancel or error event,
  left Slice disabled until the watchdog fired (Playwright advanced the
  page clock). No link or preview survived. An explicit new slice used the
  retained mesh without reopening it. This is not immediate crash detection.
- Closing the Chromium tab during nine-knurl slicing closed the engine
  worker. Current sandbox memory read 710 MB at that point. A fresh tab in
  the same context started empty with no worker, download or enabled Slice;
  selecting the box again produced 15 layers. This disposable page has no
  draft recovery. The browser went offline before file selection on every
  page; no upload or server retry was observed. Only initial static requests
  and in-memory blobs are expected.
- Cross-origin isolation uses real COOP and COEP response headers. The
  `shared` field tests visibility of `SharedArrayBuffer` on the page.
  `memory64` checks whether `WebAssembly.validate` accepts a minimal i64
  memory section. Neither probe runs a slicer. This [serial
  wasm32 build](orca-wasm-smoke.md#build-identity-and-runtime-boundary)
  has no pthread pool or imported shared memory. A threaded build would
  need shared memory, isolation, a real scheduler instead of the serial
  shims and independent tests. A memory64 port needs a separate 64-bit
  build and adapter; isolation by itself doesn't change the pointer width.
