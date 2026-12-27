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

- Local sign-in: `capture::local_routes(identity, Some(owner))` takes the
  same `Arc<LocalIdentity>` used to open the recorder. Host holds the exact
  session credential and Admin grant through a save.
- Supervisor: use one `capture::Supervisor::bind()` for the recorder and
  `capture::ingress_routes`. Mount only behind verified human ingress.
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

## Read and edit

`GET /api/settings/capture` returns `edit`, `phases`, `purposes`, `presets`
and `channels`. Keep the returned `edit.revision` unchanged. Use only the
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
  "series": []
}
```

This replaces the whole schedule document, not just the selected device.
All five lists are required. Keys, not list positions or labels, identify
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

`edit.archives`, when present, replaces the entire list. `[]` clears it;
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
Graph tier and buffer bounds (#1195) remain separate from these choices.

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
