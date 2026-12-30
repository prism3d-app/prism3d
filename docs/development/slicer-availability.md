# Browser engine availability

[`browserPicker`](../../apps/slicer/web/src/availability/picker.ts) answers two
different questions: which distributions could this person choose for this
target, and is the requested engine available? A distribution can be a valid
choice for a new job even when the saved build is unavailable.

Pass one current snapshot:

- `distributions` maps stable distribution IDs to trusted host summaries.
  Keep forks separate even when names, targets and versions match. `allowed`
  is the host decision, not a preference. For each build and target, supply
  current approval, qualification and browser support together. Do not
  derive these from a document, a cached package or a generator string.
- `enabled` is one person's set of distribution IDs. `preferred` is the
  printer's default distribution ID or `null`. Changing the set must not
  rewrite the default. Recompute with fresh inputs on account or policy changes.
- `target` identifies the printer and nozzle in microns. `saved` is `null`
  or the existing [selection](3mf-round-trip.md#switching-engines-without-rewriting-the-model).
  Its opaque key and filament count must match within that distribution.

`rows` keeps the personal switch separate from any restriction. Only
`choices` contains the IDs to offer. The `decision` checks the saved selection
before considering a default for a new plate. A refusal points to Settings;
it does not change the plate, enable anything, pick a replacement or upload.
With no requested engine and eligible choices, `choose` requires an explicit
choice even if only one remains.

This is an in-memory decision, not a Settings store, recipe reader or grant.
The [tests](../../apps/slicer/web/src/availability/__tests__/picker.test.ts)
exercise metadata changes without reading package data. They don't cover shell
startup or first use. Keep modules, full profiles and workers out of listing
and toggling. At use time the host still has to verify the current grant and
exact [package](browser-extensions.md#activating-an-exact-pin) and
[SDK identities](../adr/0037-slicing-sdk.md#what-a-version-identifies).
See [ADR 0034](../adr/0034-slicing.md#which-slicer-starts).

## Host summaries for Settings and the plate

The document host can supply `RuntimeOptions.browserEngines` when installing
the [runtime](../../shared/web/src/runtime/runtime.ts). Return a current
map of [summaries](../../shared/web/src/runtime/contracts.ts) for the
verified session, or `undefined` if the host cannot establish availability.
Do not read package assets to populate the map. The runtime skips the host
read without a session or an installed Slicer. A release that supplies no
provider ships no engines: it gets an empty map, not an error or a fallback
to cached packages.

Call `availability()` on the latest ready preference for each read. Pass
the result to `browserSettings` to list all distinct usable printer and
nozzle pairs per distribution. An enabled ID missing on this device stays
visible as `missing` so the person can turn it off. For a plate, pass the
same inputs to `browserPicker` with its target, preference and saved pin.
Settings does not select a printer or change its default.

On an explicit start, [`localJobsFor(model)`](../../apps/slicer/web/src/local/jobs.ts)
checks the plate's exact distribution ID, key and filament count against
the current choice and summaries before calling `RuntimeOptions.browserSlice`.
The host receives only the verified session and selection reference, not the
model or its settings. Return `undefined` if no grant exists. Otherwise supply
the independently resolved SDK description, a grant lifetime, a request
timeout and lazy asset readers. The SDK adapter derives the key from the
description and checks it against the plate before reading assets. A changed
description cannot silently reselect a different engine or build.

Withdrawing either the host grant or the session drops the active job and
any result tied to that lifetime. A new attempt needs a new host resolution.
Neither release supplies a production provider. The signed fixtures and
their host bindings are test-only.

## Personal selection across devices

Workspace and Workshop mount `GET` and `PUT /api/slicer/browser-engines`
behind the same private profile admission as Library. Slicer owns the
record in its own database. A signed-in person can read and replace only
their own set, including when [server jobs](slicer-jobs.md#release-responsibilities)
are disabled. An Admin cannot edit another profile's set.

GET returns `profile_scope` and `revision` (UUIDs) and `enabled` (sorted
distribution IDs). A new profile starts with no engines enabled and a nil
revision. PUT the same object with the new set. Success returns the saved
object with a fresh revision, even when clearing the last ID. On
`412 stale_preference` discard the draft and reread before offering another
edit. Never replay it under another profile or overwrite a newer device's
choice. Do not treat unavailable storage as an empty preference.

Requests are limited to 16 KiB and 64 distinct protocol-1 IDs, each up to
128 ASCII characters. The first character is alphanumeric; subsequent
characters may also include `.`, `_` and `-`. Keep valid IDs for distributions
that are missing on this device. They are not grants. Apply the current
picker checks locally. No package bytes, profile catalogs, job defaults or
device capabilities are synchronized by this route.

[`watchBrowserEngines`](../../apps/slicer/web/src/availability/preferences.ts)
uses the document runtime's session and Slicer API address. Settings and
the picker can observe the same record. A switch replaces just one ID in
the complete saved set. Every write, including a stale or uncertain one,
refreshes the record for all readers. A switch from a previous read or
session cannot submit a new draft. Unsubscribe when the view closes.

**Settings → Slicer** lazily places the Slicer-owned `slicer-settings`
contribution. The contribution joins the current preference with trusted
browser distribution summaries, not package contents. It distinguishes
empty availability from an unavailable read, and a restricted engine
cannot be enabled. The person can clear a saved preference for an engine
that is no longer available. The contribution does not edit a printer's
preferred engine or a plate's pinned selection.

Pass the latest `EngineChoices` to `start`, not a snapshot taken when
opening the picker. A retired read, closed watch or
missing host metadata returns `undefined`. While loading, refreshing or
unavailable, do not start a job. The local adapter checks the exact
selection before preparation, before each profile or worker request,
when the worker arrives and before accepting output. A refusal ends that
attempt without clearing the selection. The host must still revoke the
grant lifetime to interrupt work in progress; these checks do not watch
for changes or replace package verification. The
[isolated browser tests](../../e2e/apps/slicer/local-plate.browser.ts) use a
stand-in preference endpoint and signed test packages; they do not install
engines. The packaged Settings checks exercise the release's empty list and
verify that opening it reads only the personal preference, without loading an engine.
