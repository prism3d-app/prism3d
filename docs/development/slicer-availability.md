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

## First use from the mounted picker

The [profile picker](../../apps/slicer/web/src/elements/page/profile-picker.ts)
filters the release's exact combinations against live metadata. A disabled
default, disabled pin or empty set points to Settings, not a substitute.
Refreshing the preference retires the previous settings inspection. Merely
re-enabling a distribution must not restart it. Profile confirmation and
explicit settings review may read the selected profile data, not start a
worker.

The [browser action](../../apps/slicer/web/src/elements/page/browser-slice.ts)
uses the model's existing job coordinator. It checks the current visit,
plate, hardware, session and availability again on activation. A blocked
browser selection cannot fall through to native consent. Keep cancellation
bound to the running plate when the person selects a sibling. A retry is a
fresh request, never a fallback to a different package or a server upload.

The [mounted tests](../../apps/slicer/web/src/elements/page/__tests__/browser-slice.test.ts)
use two signed mesh-echo packages to check the job's recipe, access changes
and sibling results. Their output is **not** a printable toolpath. Keep the
ephemeral authority, package sources and worker instrumentation out of
release publications. A passing fixture does not qualify a real engine.

The [packaged scenario](../../e2e/slicer-browser-engines.ts) uses the same
checks in Workspace and Workshop. Only the test document's import map
decorates the installed runtime and page constructors. The real session,
preference API, editor, SDK and verifier remain in the path. The model
worker is expected when a file opens; the engine worker and package must
wait for the local action. Losing a cache entry must not cause a release
fetch until an explicit retry. Run:

```sh
sh e2e/run-projects-standalone.sh --config owner.config.ts projects-browser-engines.owner.browser.ts
python3 -m tools.e2e.sandbox composed --project=workshop composed.browser.ts --grep 'browser engines'
```

## Inspecting one plate's settings

Call [`reviewPlateSettings`](../../apps/slicer/web/src/settings/resolve.ts) for
an explicit review, not on picker discovery. Pass the open model, plate ID,
chosen execution location and cancellation signal. Review prepares one plate
locally. It never starts a slicer, approves an upload or switches engines.
Cancel on navigation and discard a review when `current()` becomes false.

- **Browser:** pass the live `EngineChoices`. The same host checks and
  Protocol 1 `validate` used by Slice resolve the pinned catalog and return
  the recipe. Inspection does not supersede a job or invalidate its file.
  `resolve` reports the effective value and source (profile, Global, plate,
  object, part, machine or filament slot). A missing value is `null`, not
  zero. Use the exact object and part IDs from the snapshot. A proposed
  change is a field check, not a mutation or a substitute for validating
  the resulting plate. Slice validates again.
- **Server:** pass the current `Choices` and expected offer. Review checks
  the exact build, target and native profile tuple and runs the same local
  STL/3MF preparation as [server submission](slicer-jobs.md#one-plate-at-a-time).
  The offer declares no editable fields. Even a string in its override map
  is fixed, not permission to change it. A custom width is unsupported;
  an edited plate that cannot be exported is refused. Only confirmation
  can send a prepared plate. The server independently checks the job.

The [app mapping](../../apps/slicer/web/src/settings/intent.ts) adds no
wire fields. Match native keys by namespace. For a semantic query, supply
only reviewed app bindings for the exact selection. Never derive them from
display names, imported settings, templates or package code. Both the
declared rule and the binding must agree. Local edits additionally require
`localSettings` and explicit local support. An automatic sentinel is not
an explicit number. Percentages require the same reference quantity.

The [fixtures](../../apps/slicer/web/src/settings/__tests__/resolve.test.ts)
bind 0.42 mm outer-wall width to `outer_wall_line_width` and
`external_perimeter_extrusion_width` on different test builds. A general
width is not a substitute. A percentage of nozzle diameter cannot be copied
as a percentage of layer height. These examples do not qualify a production
adapter. Without a reviewed mapping, expose only declared native fields.

## Choosing native profiles

Each [picker offer](../../apps/slicer/web/src/profiles/offers.ts) combines a
`ProcessCatalog` selection with its normalized `describeLocal().native`
metadata, a hardware catalog model ID and a reviewed initial slot-to-tool
route. These are lightweight release inputs, not full profile contents.
The offer can flag a preferred tuple for a printer/nozzle and identify a
known source application's name. The app checks the exact selection digest
before displaying the offer and filters against current host decisions,
personal availability, printer and nozzle. Do not grant access based on an
application name, display label, preference or 3MF metadata. The bounded
foreign `Application` hint can offer a review, never an automatic switch.

Only unpinned plates get preference suggestions. Choosing from a list does
not activate an engine: confirmation [validates the staged plan](../../apps/slicer/web/src/settings/switch-profile.ts)
with the SDK. Carry raw edits only within one compatible native context.
Never reconstruct a combination from independent profile
names. Slot and process pickers preserve the other profile pins. The result's
existing SDK recipe retains its selection, including all build and preset
digests; never resolve old result labels from today's picker.

The [personal store](../../apps/slicer/web/src/profiles/personal.ts) saves
only sparse Global process changes against the exact selection in IndexedDB.
Require verified remembered access and scope records by installation path
and profile. Validate again on application. Neither user nor administrator
can mutate a shared preset through this personal action. Cross-device sync
and production package delivery are not implied.

## Foreign settings and exact reopen

The worker sends an [inert projection](../../apps/slicer/web/src/import/foreign.ts)
only for foreign models. Limit it to 1,024 rows and 64 KiB, excluding
instructions, paths and credentials. Keep material IDs and paint on the
original geometry. A directional purge matrix is displayed in source order,
not interpreted as a tool assignment or copied into personal settings.
The [editable writer limits](3mf-round-trip.md) still apply.

The [comparison](../../apps/slicer/web/src/settings/translation.ts) uses the
reviewed file vocabulary and the exact selection’s `fields` and `rules`.
Do not infer semantics from a brand, Application, matching native key or
preset label. Require one matching meaning and role, a compatible unit or
relative basis, and explicit local support. Keep object and volume IDs at
their original scope. Block an incomplete projection or unrepresentable
region instead of applying a partial translation. Confirming the choice
checks the staged overrides against the current grant and actual SDK rules.
This is not an import path for native instructions.

Seed only a new selection. A previously visited plate or project namespace,
including an explicit reset to no overrides, wins over translation. An
editable manifest wins over retained source settings and today’s preference.
`revalidate` checks only the exact active selection without recording an
edit. Recheck after changing the saved input or retiring the preference
watch. A stale result retains only its selection for display, not executable
output. [Packaged scenarios](../../e2e/slicer-pinned-recovery.ts) verify
the worker request and Library round trip in Workspace and Workshop.

## Editing process settings

Both shells use the same [print panel](../../apps/slicer/web/src/elements/page/process-panel.ts).
Opening a model compares its selected pin to the app's `ProcessCatalog`
entries and watches browser preferences when there are offers. Listing
never loads engine assets. **Review print settings** explicitly requests
SDK validation. On a plate change or document edit, retire that
review and recheck the current plate. Heights, search, group and scope are
view state; they must not write settings or replace the viewport.

The release supplies no qualified browser profiles by default. Supply an
exact `ReviewedBindings` entry to `SlicerPage` only after testing the field's
effect on output for that build. This is trusted app data, not a new SDK
message or a way to install a package. The [shortcut table](../../apps/slicer/web/src/elements/page/process-fields.ts)
uses meaning and role, not engine or display name. Give additional verified
process fields a `display` label, group, aliases and optional help. They
appear in Full and search without adding a renderer. Protocol 1 declares
numbers, booleans and enumerated choices. Don’t infer editable text, colors,
curves or material routing from native strings.

Use [reviewProcess](../../apps/slicer/web/src/settings/process.ts) to read
Global separately from plate exceptions and stage an edit. Reset is `null`,
not the current parent value. Check the candidate with the SDK before
committing to the document history. The server's curated profile is still
read-only and cannot substitute for a saved browser plan.

### Editing one occurrence

Pass the model-issued `PartRef` from a single selected occurrence to
`review.part(ref)`. Selection alone does not enter part scope. The
[scope controls](../../apps/slicer/web/src/elements/page/process-scope.ts)
remember the previous Global or plate scope. Changing the selected occurrence
or plate leaves part scope rather than silently retargeting an edit. Neither
the part name nor its position in a filtered list identifies the target.

Require `localSettings` and an exact reviewed process binding with `local`
support. Validate the staged local delta against the pinned SDK snapshot;
never write a rejected value to the plate instead. For 3MF, edit the build
occurrence (`iN`), not the shared mesh or an individual region (`iN.pP.fF`).
An explicit region value wins over that occurrence. Display the plate value
alongside the part value. Reset removes only that key at that scope. For
plain input, target the selected body, not the common object that contains
all the bodies. Unsupported edits stay in the document.

The isolated test adapter checks the effect of wall count on deposited paths
for two occurrences. This evidence is specific to that fixture, not a reason
to enable a production engine or infer settings from a vendor 3MF.
