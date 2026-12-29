# Slice a stock U1 fixture in a browser worker

[#1589](https://github.com/prism3d-app/prism3d/issues/1589) tests the
[standalone worker](orca-wasm-smoke.md) in Chromium, not a Node simulation.
It has no product route, account, backend or printer. Use synthetic files
only. Never print the output or serve this test build to users.

## Run

First [export the pinned stock worker](orca-wasm-smoke.md#export-from-source).
Then, from the Prism3D root:

```sh
python3 -B -m tools.e2e.sandbox orca-browser --reporter=list
```

The sandbox installs locked E2E dependencies, takes the shared browser turn,
allocates two loopback ports and starts **only** the [pinned Playwright
browser](../../e2e/screenshots.yaml), not the Workshop stack. It serves a
static Vite build and tears down that browser after the tests. On Apple
Silicon the pinned Linux amd64 browser needs Docker's amd64 support. This
doesn't run or emulate a native slicer.

To try it interactively after building, use a fresh browser profile:

```sh
cd e2e/apps/slicer/orca
../../../../shared/web/node_modules/.bin/vite build
../../../../shared/web/node_modules/.bin/vite preview --port 4187
```

Open `http://127.0.0.1:4187/`, go offline after **Choose a model**, select
the fixture and click **Slice locally**. Stop preview with Ctrl-C. Use
preview, not a dev server: preview sets the document's network policy.
`target/orca-browser` and `target/orca-page` are disposable build outputs.
The ordinary isolated Slicer suite does not build this experiment or test
the real WASM: run the command above explicitly.

## What the test observes

The [Playwright scenarios](../../e2e/apps/slicer/orca/worker.proof.ts)
start with the [stock STL and 3MF](../../e2e/slicer-orca-model.ts). The
10 × 8 × 3 mm box starts at (33, 27, 0). The 3MF test adds a +30 mm X
build-item transform, not a change to its vertices. This asymmetric check
detects a lost transform or a worker returning a constant box. It is not
the native reference ZIP's byte identity.

On Chromium with Playwright 1.66.1:

- The real worker reports numeric progress. The existing U1 deposition
  parser and `ToolpathPreview` draw 15 layers; moving the slider to the
  first layer shows Z 0.25 mm. Outer-wall X spans 33.21–42.79 mm on STL
  and 63.21–72.79 mm on the translated 3MF (within 0.05 mm). Removing the
  transform fails the left-edge check by 30 mm.
- The downloaded file hashes to the exact SHA-256 of the worker reply,
  captured separately before rendering. The test checks the engine, three
  preset names, 55 °C bed heat and `PRINT_END`. It does not compare
  timestamped bytes between jobs.
- Cancellation clicks the real control at a `Print` progress event,
  after loading and before export. The worker terminates, no download or
  preview appears and the next slice uses the retained mesh without
  reopening the file.
- A malformed STL and a 3MF with a project hook fail before engine startup.
  A closed box translated off the bed reaches Orca and fails without output.
  A fresh job succeeds. Missing worker support reports **Engine unavailable**.
- The browser goes offline **before** file selection. The test observes
  context requests, WebSockets and CSP violations on success and failure.
  Only initial static GETs and local `blob:` reads are expected. No API
  calls, server job, uploads or external engine requests are allowed.

## Boundary and costs

This is a fixed, compile-time test of one engine, not a package loader.
The [browser target](https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/engines/orca/browser.cmake) reuses the
same official source, profile closure, dependency pins, patches, license
obligations and serial 256–512 MiB memory as the [Node build][node].
The producer checks its own lock. The [fixture](../../e2e/apps/slicer/orca/vite.config.ts)
independently checks the exact bytes it bundles against the app's
[stock lock](../../e2e/apps/slicer/orca/browser.sha256). Missing or
changed files fail the build; there is no download or fallback.

| Build output | Bytes | `gzip -n -9` bytes | SHA-256 |
| --- | ---: | ---: | --- |
| `browser.wasm` | 10,571,470 | 3,378,438 | `29401ec12f9d48955f4c8f020acb097ff2874c738888c00621011d8fe8331dc8` |
| `browser.mjs` | 96,855 | 27,548 | `114afe29b965292841cb87042622a0cf26ab351cfa32a45ebcd894dc6c0c990a` |

The [worker](../../e2e/apps/slicer/orca/engine.worker.ts) runs once per
attempt. It embeds the trusted Emscripten factory and base64 module so
it needs no fetch. The Vite size warning reflects this deliberate overhead;
the table measures the link outputs, **not** the larger fixture bundle.
The generated fallback URL for `browser.wasm` is not an asset to serve.
The worker supplies `wasmBinary` and a fixed `locateFile` itself. Its blob
inherits `connect-src 'none'` and Wasm-only compilation permission from the
page. No scripts, credentials, URLs, presets or model filenames come from
the input. The module uses the [35 smoke imports][imports]
plus `env.report(i32)` for progress. The generated JS supplies private
MEMFS, synthetic environment values and clock helpers. No host paths,
network imports, shared memory or cross-origin isolation are needed.

The [input check](../../e2e/apps/slicer/orca/input.ts) accepts a zero-header
binary STL or a three-entry plain 3MF. Slicer's own `prepareThreeMf` audits
the model and bakes placement before the test expands the resulting mesh.
The page retains one closed, seated part and copies only its positions to
the worker. Limits: 1 MiB file, 4 MiB expanded archive, 20,000 triangles,
60 seconds for worker startup and slicing, 512 KiB result **after** export.
These are refusal limits, not performance measurements. A new job gets a
fresh instance; termination discards its heap and in-memory files.

The fixture uses the stock projection only on its direct worker output.
It does not label that output as a verified server revision or extend the
Library parser. It neither consumes nor extends the [Store's `serial-v1`
runtime](browser-extensions.md#running-a-verified-package). The production
path still needs a separately reviewed host adapter, signed package,
public SDK, typed warnings and diagnostics. Do not ship the inline worker.
The [same-source comparison](orca-u1-comparison.md) found differences in
the paths and feed rates. See [resource and recovery measurements](orca-browser-limits.md)
for browser limits. Do not enable this experimental engine.

[node]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md#build-identity-and-runtime-boundary
[imports]: https://github.com/prism3d-app/prism3d-slicer/blob/ca672aa88f25db5adbd1d2216c4c9483826c7f2f/docs/orca-wasm-smoke.md#imports
