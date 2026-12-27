# Capture settings API

Settings edits the [installation capture policy](observations-capture-v1.md).
This is an Admin-only interface, including read and preview. It does not
change polling, live monitoring, print qualification, bindings or rule
configuration. It grants no access to recorded values or equipment.

## Mount once

The release merges [Host's routes](../../host/service/src/capture.rs) into
its Settings router. Do not mount them when capture is absent. Use the
release's installed capabilities for navigation, not an endpoint probe.
Set `SettingsContext.capture` to `true` only in releases that mount these
routes. Omission hides the category; a mounted but unavailable recorder
still offers the category and a retry. The isolated Settings host exercises
this opt-in without activating a release.

- Local sign-in: `capture::local_routes(identity, Some(owner), offer)` takes the
  same `Arc<LocalIdentity>` used to open the recorder. Host holds the exact
  session credential and Admin grant through a save.
- Supervisor: use one `capture::Supervisor::bind()` for the recorder and
  `capture::ingress_routes(identity, Some(owner), offer)`. Mount only behind verified human ingress.
  Recheck the original user with Core; no fallback to cookies, claimed
  roles or a local session. Clear private drafts on `x-filament-access: denied`.
- For Machines use the existing `Arc<PrinterHistory>` that receives polls.
  For a standalone shared `Arc<Mutex<Recorder>>` use
  `prism3d_observations::capture::administration`. These are alternatives,
  never two writers. No handler creates a recorder or reconnects a provider.
  After an uncertain standalone commit, Settings can verify a rollback but
  cannot renew producer grants. If the epoch advanced it returns `503` and
  preserves the producer's epoch conflict. The release must reload and
  re-register verified bindings before replacing the shared recorder.
- If the release supports capture but the owner failed to open, mount with
  `None` and return `503` after admission. A healthy owner with no registered
  series returns `200` with empty `channels`. Installed activation is separate
  ([#478](https://github.com/prism3d-app/prism3d/issues/478)).

### Choose the installation offer

The release passes a [capture `Offer`](../../host/service/src/capture/offer.rs)
as the last argument on either mount, including the archive-aware variants.
Choose it for the installed producer and consumer set, **not** from the URL,
display branding, caller headers or the devices currently online. Use one
mount per installation. A product without a recorder does not get an offer.

| Offer | States | Sampling purposes | Bindings and archive targets |
| --- | --- | --- | --- |
| `Workshop` | All six | All four | Machines and places |
| `Printers` | All six | History, pre-event, archive | Machines |
| `Filament` | Idle | History, detector, archive | Places |

The same selection applies at first use, to preset cells, and to effective
values and impacts. The archive sampling purpose is not permission to
configure an archive destination: that still requires a catalog. A printer-only
mount does not advertise ordered inputs. A drying-only mount omits print
prefixes from effective bounds and retention previews. The recorder's numeric
ceilings in `retention_options` are not a list of enabled controls.

Round-trip the complete `edit` document. Previously stored sampling cells
and buffer limits outside the offer are read-only, even on dormant overrides.
Both preview and save reject changes to those settings, including indirect
changes to registered readings through reassignment. The owner still checks
the original revision at commit. An archive replacement covers **only** the
offered targets; Host preserves the other rules at that revision and never
accepts them from the restricted client.

## Read and edit

`GET /api/settings/capture` returns `edit`, `phases`, `purposes`, `presets`,
`retention_options` and `channels`. Keep the returned `edit.revision` unchanged. Use only the
`edit` object as the JSON body for both preview and save, for example:

```json
{
  "revision": "a7da9253-e25f-470c-a1e1-9b3c8712f331",
  "workshop": [
    {"phase": "idle", "purpose": "history", "sampling": "on_change"}
  ],
  "profiles": [
    {"id": "975308d2-f259-44c7-9dd1-b3985b7c5663", "name": "Bench",
     "schedule": [
       {"phase": "print", "purpose": "history", "sampling": {"interval_seconds": 10}},
       {"phase": "print", "purpose": "archive", "sampling": "off"}
     ]}
  ],
  "assignments": [],
  "devices": [],
  "series": [],
  "retention": []
}
```

This replaces the whole schedule document, not just the selected device.
All six lists are required. Keys, not list positions or labels, identify
entries. The optional [archive selection](#session-archives) uses the same
edit and revision. A new profile still needs only `id`, `name` and `schedule`.

- A schedule is a list of unique `(phase, purpose)` cells. Phases are
  `idle`, `preparation`, `print`, `pause`, `fault`, `cooldown`. Purposes
  are `history`, `pre_event`, `detector`, `archive`. Sampling is `off`,
  `on_change`, `full` or `{"interval_seconds": N}`. `N` must be an integer
  from 1 through 4,294,967,295 inclusive.
  Omit a cell to inherit. Missing workshop cells are off.
- A profile has a stable UUID (generate one for a new profile), a name
  and a schedule. `presets` are named starting schedules, not assignments.
- `assignments` entries are `{device, profile}` with a profile UUID;
  `devices` entries are `{device, schedule}` and `series` entries are
  `{series, schedule}`. A device is `{source, generation, device}` with
  three opaque UUIDs. A series is `{device, capability, channel}`, where
  `device` is that composite key, and `channel` is a UUID. Use the identities
  returned by the owner. An inactive assignment or override can be kept or
  removed but cannot be created or edited until its target is registered.
- Each registered channel has `series`, current `phase`, `bindings`, `rules`
  and `effective` cells. Each effective value carries `sampling` and `origin`:
  `series`, `device`, `{"profile": UUID}` or `workshop`. Bindings identify a
  machine or place, revision and effective interval. Rule entries identify
  the binding, rule UUID, required detail, current eligibility and prior
  interruption. Eligibility is `disabled`, `too_coarse` or `sufficient`,
  never a claim of equipment readiness.

## Display names

For [#478](https://github.com/prism3d-app/prism3d/issues/478), wrap the capture
router in `capture::with_display(routes, directories)` before merging it into
Settings. Bind only installed [owner directories](../../crates/contracts/src/observations/capture_v1/display.rs)
to the recorder's Host audience. Both read and preview require a current
Admin. Each owner verifies the caller before reading, and Host rechecks
after the lookups. A refused or failed lookup fails the request. No lookup
contacts a provider or runs on the polling or save path.

- [Machines](../../apps/printers/service/src/printers/history/bindings/display.rs)
  supplies saved workshop printer names and recognized sensor captions at
  the current connection revision. [Filament](../../apps/filament/service/src/place_climate/display.rs)
  supplies the saved place and reading names for open channel assignments.
- Supply device and rule captions from their owners for the same exact
  `BindingScope` and registered rule IDs. The normalized Devices and
  Automations v1 records don't themselves store friendly names. Omit
  unknown captions; never use legacy entity selectors, addresses, raw
  values, grants or rule configuration as labels.

GET and preview return a sparse `display` list, omitted if no names are
available. Each entry has `series`, nullable `device` and `reading` names,
and `bindings`. Each binding entry contains the same `binding` as a rule
input, a nullable target `name`, and `rules` pairs of `{rule, name}`.
Host only includes names matching offered registrations, including
generation, binding revision and interval. Conflicting captions for the
same field are omitted. A rename does not change capture policy.

Use these as text only. Show IDs when names are unavailable or ambiguous.
Never transfer a label, assignment or archive selection to a replacement.
Do not submit `display` with an edit.

## Graph history and pre-event bounds

Return the entire `edit.retention` list even when editing only names,
sampling, assignments or archives. Omission or `null` rejects the edit.
`[]` removes all explicit bounds. Neither operation changes a sampling
cell. For example, with the profile above and a recorder that permits
at least 100 buffered records per series:

```json
{
  "retention": [
    {
      "target": "workshop",
      "graph": {"tiers": [], "retain_seconds": null}
    },
    {
      "target": {"profile": "975308d2-f259-44c7-9dd1-b3985b7c5663"},
      "graph": {
        "tiers": [
          {"after_seconds": 60, "bucket_seconds": 10},
          {"after_seconds": 600, "bucket_seconds": 30}
        ],
        "retain_seconds": 3600
      },
      "pre_event": {"seconds": 30, "max_records": 100}
    }
  ]
}
```

Each unique `target` is `"workshop"`, `{"profile": UUID}`, `{"device": DeviceKey}`
or `{"series": SeriesKey}` using the same composite keys as sampling.
Include `graph`, `pre_event` or both. Remove one to inherit it, or the whole
entry to inherit both. A referenced profile must exist. As with sampling,
only registered devices and series accept new or changed overrides.

Use the returned `retention_options` limits, not the example values:

- `graph` is one schedule. `tiers` has at most `max_tiers` (32) entries,
  youngest first. Ages are nonnegative whole seconds, widths positive
  whole seconds. Each must strictly increase. `retain_seconds` is required:
  positive and greater than every transition age, or `null` for no scheduled
  expiry. All three numbers are bounded by `max_graph_seconds` (4,294,967,295).
  `tiers: []` keeps captured resolution. The display budget still applies.
- `pre_event` requires positive whole `seconds` up to `max_pre_event_seconds`
  (3,600) and a positive integer `max_records` up to the recorder's
  `max_records`. This is a per-series memory limit, not the archive's
  shared session limit. The first bound reached wins. Off stops additions;
  only the sampling cells turn collection on or off.

`channels[].retention` gives the effective `graph` and, where offered, `pre_event`, each
with its own `origin`. Series wins over device, assigned profile and workshop
in that order. `"release"` means no explicit choice: the release graph
fallback or the recorder's hard time and count ceilings. These bounds
never enable capture. `impacts[].retention`, when present, has `before`
and `after` in exactly this shape, including changes of origin alone.
Count a retention-only impact even when its sampling `changes` is empty.

Graph grouping runs at read time. Only complete aligned buckets are eligible;
changing resolution never creates missed observations. Expiry advances the
[durable graph boundary](observations-measurements-v1.md#graph-expiry-and-retirement)
on the owner's next due tick. Lengthening or disabling expiry cannot reopen
it. Neither expiry nor grouping prunes archive receipts or ordered detector
inputs. Shortening a buffer trims live evidence on commit. A larger buffer
cannot recover evictions. A print prefix still requires the owning session's
authorization and is frozen at opening, not reselected at each edit.

## Session archives

Use the [archive-aware administration port](../../crates/contracts/src/observations/capture_v1/archives.rs)
in releases that offer this capability. Use `local_archive_routes` or
`ingress_archive_routes` **instead of** the schedule-only mount, with the
same `PrinterHistory` or `capture::archive_administration` on the shared
recorder. Neither mount starts a worker.

The release binds `Observations::with_archive_policies` before opening the
recorder. Supply `LocalObjects::policy_catalog` with the Observations grant
and only the [approved assignment subjects](../../storage/service/README.md)
permitted for new archives. Rebind to the same owner namespace with fresh
grants on restart. No assignment or approval is created by a capture edit.

`GET` adds `archive_options` when a catalog is bound:

- `channels` pairs a `target` with a `channel` (exact series plus binding
  revision). Copy these objects; never substitute another generation or
  infer identity from a name. Only dedicated printer temperature and fan
  readings and dryer power and energy meters are applicable. A temperature
  target stays with its reading.
- `policies` contains `{name, policy}` entries. Copy the opaque `policy`
  object, including its exact catalog revision and owner approval revision.
  Even withdrawal followed by approval of the same policy invalidates the
  earlier choice. A saved choice missing from this list needs review.
- `max_channels`, `max_records` and `max_retention_days` bound each rule.
  The limits are not defaults. Retention is a positive whole number of
  days after the confirmed end, or explicit `null` for no automatic expiry.
  The positive reading count covers the whole session, including any print
  prefix, in the selected channel order. It is not a byte quota.

For example, add this `archives` list to an edit with the referenced
profile, assignments and independently enabled archive sampling:

```json
{
  "archives": [{
    "profile": "975308d2-f259-44c7-9dd1-b3985b7c5663",
    "target": {"place": "fc9eaeb7-0402-4178-b5ad-b282867ef010"},
    "channels": [{
      "source": "0512bade-153b-4fd1-b34d-0b4785ec6d59",
      "generation": "fb7b9b5d-63a0-46ff-bf9d-68c26e693ae2",
      "device": "3c8dc257-02f2-428f-867c-1dffa7c4a756",
      "capability": "power",
      "channel": "00533003-26f6-4f73-a73a-c12ed82bdadd",
      "revision": "14f29d80-714a-4912-b080-48cf9c370512"
    }],
    "outcomes": ["succeeded", "interrupted"],
    "max_records": 5000,
    "retention_days": 14,
    "policy": {
      "id": "92858f06-63a5-41dc-8125-33999f8fd515",
      "revision": "977a99ba-1536-4cfa-a1c8-17a83622fa72",
      "approval": "5210ed83-b971-414a-918b-3ca34796c622"
    }
  }]
}
```

Choose one or more distinct channels and outcomes per target. A `machine`
can also use `failed`. A profile may have rules for different targets.
Each target has at most one rule; all its selected devices must be assigned
that profile for the rule to apply. Unassignment makes it dormant. A missing
rule means off, even for a Full archival sampling preset. An unchanged rule
may survive a registration gap, but selecting new channels requires current
registrations. The selector requires the original bindings at use.

`edit.archives`, when present, replaces the entire offered list. `[]` clears it;
omission preserves it even on a schedule-only save. A profile referenced by
a retained rule cannot be deleted. Preview returns `archives` on rule or
assignment changes: `before` and `after` lists plus `assigned_before` and
`assigned_after` targets. Assignment is not proof of recording, Storage
availability or permission to open a recording.

## Preview and commit

`POST /api/settings/capture/preview` returns `revision`, `impacts` and
`preserved`. Each impact identifies its series and bindings. Its `changes`
list includes phase and purpose, `before` and `after` values with origins,
and `rules` with the affected binding, rule UUID and eligibility before and
after. Inactive phases count. `preserved` lists unchanged effective device
and series overrides across registered channels, including explicit off.
Previewing neither writes settings nor reserves a revision.

`PUT /api/settings/capture` checks the full edit again, sets the effective
time on the server and returns `{"revision": UUID}` after commit. If the
recorder is busy, the save returns `409` rather than holding a Host grant
while waiting for the recorder. After staging the
policy and coverage changes, the recorder rechecks authority just before
commit. A printer poll or retirement can interrupt a stalled final check:
the uncommitted edit rolls back and Settings must review again. A dispatched
commit is never cancelled to make room for a poll. Reload
after a lost reply. Never replay against a new revision automatically.
All responses are private and non-cacheable. The existing
`x-filament-if-profile` precondition can reject an account switch; it cannot
authorize a request.

| Result | Action |
| --- | --- |
| `401` or `403` | Clear the editor and protected results. Recheck access. |
| `400`, `413`, `415`, `422` · `invalid_capture_settings` | Correct invalid JSON, a body over 1 MiB, media type, duplicate keys, unknown fields, target or profile choices. |
| `409` · `capture_changed` | Reload bindings and settings and review a new preview. The revision changed or the owner could not safely commit at this boundary. |
| `409` · `archive_policy_unavailable` | Nothing saved. Reload and choose a permitted policy again. Never change location or accept a newer revision automatically. |
| `503` · `capture_unavailable` | Do not substitute an empty policy. Restore availability and reload. An identity outage can also return a bare `503`. |

The [Host tests](../../host/service/tests/host_routes/capture.rs) exercise the
gates and request limits. The [composed tests](../../crates/prism3d/tests/capture_settings.rs)
use real Host checks, Observations and Storage on disposable databases.

## Using a saved rule

Pass only [Machines evidence](machines-print-archives.md) to
`PrinterHistory::provision_configured_print`, including its running poll
delivery port. For a verified [drying session](filament-drying-archives.md)
or re-established attempt use `Recorder::provision_configured`. Supply an
`ArchiveStart` with the stable attempt, archive ID, opening, owner-confirmed
scopes and optional print prefix. Never infer a drying prefix. The owner
resolves the initial destination under the saved approval, not a default.
An edit later than the opening cannot authorize retrospective selection.
Keep the original provisional handle for a live attempt.

Use the same [seal and publication protocol](observations-archive-chunks.md#selecting-a-session)
as for other trusted selections. A confirmed record and eligible outcome
are still required. Only archive receipts supply session rows. A revoked
approval prevents a new selection; an already prepared plan keeps its ID,
destination, frames, gaps and expiry on retry. Resume it from
`Archives::selection`, never from today's settings. A verified recording
may have capacity gaps. A failed or unfinished publication is unreadable
even if some bytes are present. A profile grants no file, move, command
or archive read authority.
