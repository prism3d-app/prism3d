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

This replaces the whole document, not just the selected device. All five
lists are required. Keys, not list positions or labels, identify entries.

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
| `503` · `capture_unavailable` | Do not substitute an empty policy. Restore availability and reload. An identity outage can also return a bare `503`. |

The [Host tests](../../host/service/tests/host_routes/capture.rs) exercise the
gates and request limits. The [composed tests](../../crates/prism3d/tests/capture_settings.rs)
use real Host checks and Observations on disposable databases. Graph tier
and buffer bounds (#1195) and archive selection and placement (#1197) are
separate from the phase schedules here.
