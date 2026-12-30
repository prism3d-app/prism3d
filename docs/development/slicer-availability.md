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
