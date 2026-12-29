# Bundled browser extensions

[ADR 0036](../adr/0036-extension-store.md) separates approval from execution.
`@prism3d/shared/extensions` verifies a package. It does not run it, register a
server service or qualify a printer. The [slicing SDK](../adr/0037-slicing-sdk.md)
owns engine capabilities, profiles and the plate protocol. Neither the editor
nor a document can provide a signing key, module, URL or executable glue.

## Producing a release

1. Review the publisher, module, all data, permissions, resource needs and
   corresponding source. Assign a stable `id` and a never-reused `version`.
   A change to any file or requirement needs another version.
2. Construct an [ExtensionManifest](../../shared/web/src/extensions/manifest.ts).
   IDs, versions, kind, runtime and artifact names are lowercase ASCII tokens
   (1–128 characters, begin with a letter or digit, then letters, digits,
   `.`, `_` or `-`). `publisher` is `prism3d`. `host` and `protocol` each have
   inclusive positive integer `min` and `max`; the current store host is 1.
   `runtime` identifies **reviewed host code**, not a script name or import
   path. `permissions` is a list without duplicates drawn from `input`,
   `output` and `progress`. A request grants nothing by itself.
3. Each artifact has a unique `name`, `role`, positive `bytes` and lowercase
   hex `sha256` of the exact file. Include one `module` (`.wasm`), optional
   `data` (`.json` or `.bin`), and at least one each of `license` and `notices`
   (`.txt`) and `source` (`.txt` source or exact corresponding source offer,
   or `.zip` source archive). Review the actual texts, source availability
   and rebuild instructions; hashes cannot establish license compliance.
   Keep the SDK manifest and profile resources in data. Package identity does
   not replace upstream, build, protocol or native profile identities.
4. Concatenate the files in `artifacts` order, without headers or padding.
   The verifier bounds a package to 1,024 files and 256 MiB total because
   it buffers a complete delivery before admitting it. The document pin is
   `{id, version, sha256}` with the SHA-256 of the UTF-8 `JSON.stringify`
   output of the manifest, **not** of the concatenation. Preserve key order.
   Place the concatenation at `assets/extensions/<sha256>.bin` in the
   Projects web distribution, served under `/projects/assets/` in both
   Workspace and Workshop. This static asset needs no credentials.
5. Sign the UTF-8 bytes of `JSON.stringify({schema: 1, sequence, expiresAt,
   approved, revoked})` with the registry's Ed25519 key outside the repository.
   `approved` contains the full manifest objects. `revoked` contains cumulative
   `{id, version}` withdrawals. Use positive safe integers for the strictly
   increasing catalog sequence and expiry (Unix milliseconds). A renewed
   approval needs a new sequence. No extra fields, duplicate keys or formatting.
   Ship `{payload, signature}` (the exact JSON string and hex signature) with
   the host. Pin the raw public key separately in reviewed release code, in hex.
   Never accept a publisher's key in place of this root.

No release key or production engine ships with the test fixtures. The
[fixture producer](../../shared/web/__tests__/extensions/fixtures.ts) signs
both an engine-shaped package and an unrelated palette package with an
ephemeral test authority. Neither fixture is a usable slicer.

## Activating an exact pin

The trusted release constructs `const activate = bundledExtensions(publicKey, catalog)`.
Pass a document pin separately from the host's `{kind, runtime, protocol, permissions}`
and access-lifetime signal: `await activate(pin, policy, "release", signal)`.
Use `"cache"` to request only an already installed pin, never an automatic
network retry. Release reads stay on the release origin, omit cookies and
reject redirects. No package contains a path to fetch.

Both paths reverify the signed catalog, exact version, permissions, length
and every digest. Only a complete, verified delivery replaces its cache entry.
The release carries signed metadata offline. An origin-wide Web Lock serializes
catalog and version records in local storage across tabs. The store rejects
older or conflicting sequences and remembers withdrawals even if a newer
catalog omits them. A disconnected browser cannot learn new withdrawals
until it sees a refreshed release. Clearing site data removes local history
and requires installation again. Use a secure context with Ed25519 Web Crypto,
Web Locks and Cache Storage; missing facilities fail closed.

On `blocked`, preserve the document and report the affected pin and reason.
Do not substitute another build, upload input or disable other apps. On
`verified`, only the host receives the WASM blob and named data. Verification
is not permission to instantiate on the page. Execution requires the isolated
worker boundary; no browser package enables a native adapter.

## Running a verified package

Use `await activate.run(pin, policy, source, job)` rather than passing a
previously verified blob back for execution. Each job repeats activation
before opening its own disposable module worker. Supply the host `runtime`
(`BrowserRuntime`), the selected `input` view (`Uint8Array`), `timeoutMs` and
two abort signals: `cancel` for this invocation, `access` for the caller's
permission to use the selected inputs and package. Abort `access` immediately
on withdrawal. Logout and changes to verified session permissions independently
invalidate the runtime lifetime. No session or abort reason crosses the worker
boundary. Keep the model worker separate and ignore results for stale edits.

`serial-v1` is a deliberately small reference adapter, not the slicing SDK.
It requires the `input` and `output` grants. It exposes **no host functions**,
including progress callbacks. Its only import is `host.memory`, an unshared
wasm32 page fixed at 64 KiB. The only export is `run(i32) -> i32`. It receives
the input length and returns the complete output length. Both start at byte
zero and must fit in 1–32,768 bytes. Only the selected input view is copied;
package data, application handles and ambient resources are not mapped.
The worker accepts a module up to 1 MiB with just that one function type,
imports, functions, exports, code and optional custom sections. No start,
tables, private memories or GC types. A host deadline of 1–5,000 ms includes
worker startup and compilation. A timed-out, trapped, invalid or interrupted
job returns no partial bytes. Even a `complete` output is untrusted; the app
must validate its own protocol and provenance.

Do not loosen this adapter to fit a toolchain. A real engine needs a separate
reviewed host runtime identity, pinned to its exact glue and build. Review the
behavior of each import: for example a private in-memory filesystem and a
synthetic environment are not general filesystem or process access. No
dynamic scripts, unrestricted WASI, post-processing commands or network
fallback. Qualify resource limits and exercise the same refusal and recovery
cases before enabling a new runtime.

Run `python3 -m tools.ci.web_owners run shared coverage/web/shared` and
`bun run --cwd apps/slicer/web build`, then in `e2e/` run
`PRISM3D_BROWSER_APP=slicer bunx playwright test -c apps.config.ts extensions.browser.ts extension-worker.browser.ts`.
