# Workshop permissions

**Current admission rule ([#1429](https://github.com/prism3d-app/prism3d/issues/1429)).** Every workshop is private from first start. In the bundle and standalone releases, require a verified **User** or **Admin** even for monitoring. Sign-in does not replace per-printer, resource or Admin checks. [ADR 0004](../adr/0004-oidc-sign-in.md#enforce-private-workshops-in-every-release) supersedes the open mode of [#365](https://github.com/prism3d-app/prism3d/issues/365). [ADR 0023](../adr/0023-project-app.md#workspace-library-access-transition) covers files.

**Implemented on local Hosts:** Admins manage People, invitations and
versioned access (including suspension and restoration). People is separate from
personal sign-in settings. The Host also implements [personal and shared browser
sessions, session management and local pairing](workshop-sessions.md).
[Hosted account linking](hosted-sign-in.md#link-an-existing-local-account) is
separate and needs opt-in Workshop and broker configuration. Home Assistant
ingress uses Supervisor identity, not these local session or pairing routes.

**Wider contract ([#1446](https://github.com/prism3d-app/prism3d/issues/1446)).**
Managed HTTPS, broader revocation verification across protected surfaces, and
mixed-owner dispatch are not blanket release guarantees. See the
[trusted-origin requirements](workshop-connectivity.md), the specific admission
and delivery checks below, and the [protected dispatch target](protected-dispatch-v1.md).
For current local setup and recovery see [first sign-in](../../apps/help/help/first-sign-in.md)
and [regain access](../../apps/help/help/regain-access.md).

## One profile contract

On both SQLite and PostgreSQL a Host profile has an opaque UUID, display name, `workshop_role` (`admin` or `user`), `suspended` flag, `printer_ids` and monotonically increasing `access_version`. Suspension is not a third role. Use `admin` and `user` throughout the API, CLI, private headers, shared runtime and fixtures. No role aliases, anonymous profile or `sign_in_policy` row. Unknown values fail closed. This is one fresh alpha schema; do not convert or erase earlier data.

`GET /api/session/permissions` returns `profile`, `version` and `role` from the current grant, plus `printer_ids` for a User only. Return `401` without a valid active session. Never cache this preview, expose a session secret or accept the preview back as authority. A profile/version precondition prevents a stale tab writing as someone else; it cannot authorize that write.

In **People**, only Admins can list the roster and pending invites or change another person's access. `PUT /api/people/{id}/access` takes the displayed `version`, `role`, `suspended` and, for a User, explicit `printer_ids`: `null` means all current and future local printers, `[]` none, otherwise only the listed local printer UUIDs. Reject an omitted User scope, unknown or duplicate IDs, or an Admin scope. Never turn an empty selection into all printers. Require an explicit grant on restoration. Users can monitor shared printers even with no operation grant. With no Printers installed, no operation is available.

Review the current and proposed grants before sending a write. Confirmation binds the profile ID, displayed version and proposed assignment. The Host rechecks the actor and the version under the roster lock. A `409` with `code: stale_access` means the reviewed version no longer applies; `code: last_admin` means the proposed grant would leave no usable Admin. Neither refusal commits a grant change or revokes codes. After an uncertain response, **Check People** rereads the roster rather than replaying the write. A successful self-edit invalidates the caller’s own session too.

Keep personal account controls in **Settings → General** for both roles.
**Sign out** stays in the sidebar, not in Settings. Only the owner manages
personal credentials, recovery and other browser sessions, even when another
person is an Admin. The [session rules](workshop-sessions.md#revocation-and-recovery)
do not grant access to the Admin-only People roster.

An invitation creates a User; the inviter cannot grant Admin through it. Promotion is a separate versioned action. Deletion ends access, not a transfer of authorship or private data.

`DELETE /api/people/{id}?version=<access_version>` takes the ID and version from the roster **when the Admin opens the confirmation**. Never substitute a later version. Missing or malformed versions return `400`. After locking the roster, the Host rechecks the caller’s authority and proof, the target’s version and whether a usable Admin will remain. A missing profile returns `404`; `409` distinguishes `stale_access` from `last_admin` in the JSON `code`. Only `204` confirms removal. On a conflict or an uncertain response, read People again and require a new decision. Never replay the delete. This precondition does not apply to invitation withdrawal or personal passkey removal.

**Current printing boundary:** The [workflow-profile queue](production-queue.md) is
read-only and does not correlate a physical print to a confirmed dispatch.
An active print is observed, not owned. Users can operate authorized idle
printers. Pause, resume and stop require an Admin. The target rows below
are not current grants.

## Capability matrix

Admin includes User capabilities, not another person's identity. Check the action and the resource on each request. Deny unclassified operations by default.

| Minimum | Capability | Operations and limits |
| --- | --- | --- |
| User | Monitor | Fleet, progress, readings, history, shared cameras, catalog, stock, locations and drying records. Monitoring alone never actuates a light or moves stock. |
| User | Personal settings | Own preferences, credentials, browser sessions, recovery, AI choices and personal connections. |
| User | View production | Read shared Print queue status when the workflow profile is installed. No access to other people's private notes or files. |
| User | Prepare | Discover, Library, CAD, slicing, snapshots, pins and project policies. Projects still enforces personal data, location and Inbox access. |
| User | Operate idle printers | Use supported direct controls on assigned idle printers. This grants neither a dispatch nor pause, resume or stop. |
| User (target) | Queue and print own work | Submit an exact authorized input, choose a compatible printer, manage one's own pending work or upload-only credentials, and confirm an eligible plate for dispatch. |
| User | Maintain inventory | Update shared stock, including printer parts and supplies, tags, locations, drying records, weights, labels, purchases and imports. No equipment configuration or physical actuation. |
| Admin | Control active prints | Pause, resume or stop where supported and subject to the existing device checks. This is not authority to submit or dispatch work. |
| Admin (target) | Manage shared work | Manage queue order, priority and assignments or hold, release or cancel other people's pending work, subject to eligibility and safety checks. |
| Admin | Manage people | List profiles and grants, invite, withdraw invitations, change access, suspend, restore or remove profiles. No credential management on another person's behalf. |
| Admin | Manage equipment | Enroll, probe, edit or delete printers, change camera sources, device credentials, manual control consent and printer-slot configuration. |
| Admin | Manage services | Workshop storage, location and workshop revision defaults, shared AI endpoints, Home Assistant connections and bindings, network trust, API clients, shared slicer defaults, notifications and automation. |

Only local Admins may read or change [release check consent](../../apps/settings/help/release-updates.md),
request a check or see its saved result. The Host checks the session and grant before the
request and again before recording the answer. Turning off clears the result and invalidates
outstanding checks, even if another Admin turns checks back on. Supervisor ingress does not
mount these routes. No role can install software through this feature.

Any active local User or Admin can read [saved stores](../adr/0011-settings.md#saved-stores)
in full Workshop, standalone Printers and standalone Filament. Only Admins may
add, edit or archive a store. A printer-scope assignment or inventory grant does
not authorize directory writes.

Retain [OBS overlays](README.md#streaming-overlays) as a separately authenticated integration. Only Admins issue, list or revoke links. The `/overlay` renderer contains no workshop shell or data. Printers verifies the expiring bearer grant for every `/api/overlay` read and media connection, including while streaming. No grant means no content. Permit only the selected fields and optional bound shared camera of that one printer. Changing the source must not silently grant a different camera. Never put the fragment secret in a redirect, log or session. No fleet, personal camera, history or command access.

Only Admins can open [plate checks](README.md#advisory-plate-checks), capture or
inspect reference photos, edit a detection area, request a manual comparison
or see Bambu's opted-in preparation advisory on the fleet. The U1 `review`
trigger is not a released Production bed review. No advisory confers
clearance or start permission.

Only Admins can configure [timelapses](README.md#timelapses), inspect recordings, review a Bambu file, play or download video, edit, cancel, retry and delete. These are saved workshop camera records, not live monitoring. Neither a printer assignment nor an overlay token grants access.

## Workspace Library access

See [ADR 0023](../adr/0023-project-app.md#workspace-library-access-transition) for why this
[alpha change](https://github.com/prism3d-app/prism3d/issues/1300) starts with a fresh
Library instead of opening a previously restricted Library under the new rules.

| Caller | Shared Library projects | Separate checks |
| --- | --- | --- |
| Active User | List, read, download and edit every project, including files, revisions and snapshots. | Existing edit locks, storage rules and stale-write checks still apply. No shared storage administration. |
| Active Admin | Same project access as a User. | Can administer shared storage and workshop policies under the Admin grant, not impersonate another profile or read their private data. |
| Signed out, suspended, removed or using a revoked session | No authenticated Library access. | A new session requires a currently active profile. A bookmark, open tab, cached result or old session does not confer access. |
| Standalone Workspace | Same project access for a User or Admin verified by its own host. | Keep the service listener private; the host authenticates each request and supplies a single verified profile and role. No printer or Production grant is implied. |

For every request, the Host verifies admission before forwarding the request to Projects.
No project membership or browser-supplied profile ID is an access grant. This is
request-time admission: revocation denies the next request; it does not recall bytes
already sent or cancel a request the Host already admitted. The private Production input
contract still rechecks its own current grants. On sign-out or profile change, clear
protected views and reject late results from the previous profile. Apply the same project
rule to listings, direct links, file and snapshot downloads, and mutations.

Sharing the Library does not share another profile's My Designs records, resume points,
credentials or print uploads. Only that profile can open them. Project notes start
author-only. An active signed-in profile can read a note only if they wrote it or
its author made it workspace-visible; only the author can change that visibility.
The Admin role does not override this rule. Projects does not include notes in
shared project summaries or allow caches to store note responses. The Notes view
checks for changes while open and drops its working data on leaving, access loss
or a change of session.
Printer control and dispatch still require their own grants, even for a file everyone
can edit.

## Printing without an approval step

Users can use the workshop's local printers by default. An Admin can restrict a User to specific printers without creating another role. An explicit empty set grants none. A personal cloud printer still requires the caller's own verified provider access.

For example, a User selects a plate from a project they can write to, chooses a compatible idle printer and presses **Print**. If the plate is eligible, that same User checks the bed and confirms the start. No Admin needs to be online. If the printer is busy, the request waits its turn, not for approval. When it becomes eligible the User can start it themselves.

**Queueing is not starting.** An upload, assignment, release or a printer becoming idle never starts a machine. [Assisted dispatch](https://github.com/prism3d-app/prism3d/issues/31) requires confirmation for the exact plate and printer, not a second person's sign-off. The submitter and confirmer may be the same profile.

Users cannot move ahead of other people's work by changing printers, modify someone else's request or interrupt someone else's print. Check printer access on both sides of a reassignment. Do not infer ownership of an externally started job from a filename. Admin overrides are for managing shared work, never a required stage of normal printing.

## Before sign-in

Default deny, including on the first request of an empty installation. The proposed
[unverified IP page](workshop-connectivity.md#first-contact) is not a login origin.
On a local sign-in host allow only these pre-session operations:

- Host: `GET /login`, `GET /login/return/{*page}`, `GET /api/sign-in` (setup needed, supported methods and their public choices only), and idempotent `POST /logout`. No account search, names, roles, provider secrets or installation contents.
- Host: `GET /login/invite` serves the self-contained invitation document without redirecting. Same-origin `POST /login/invite` checks eligibility without consuming the code. Only an authenticated caller can see their own display name. `GET /login/invite/return` resumes a browser-bound provider form callback; it cannot begin a new enrollment. See [setup and invitations](workshop-sessions.md#setup-and-invitations).
- Host: `GET /login/start`, `POST /login/join`, the configured provider callback (`GET` or form `POST`), and the passkey `POST` pairs under `/login/passkey`, `/login/passkey/join` and `/login/passkey/add` (options and completion). No wildcard exemption for `/login/*` or `/api/session/*`.
- Host: the five local pairing POSTs `/login/pairing/start`, `/login/pairing/status`, `/login/pairing/cancel`, `/login/pairing/options` and `/login/pairing/complete`. Require the verified origin and explicit action header throughout, and both request proofs after start. Only `complete` can spend an approved request. See [browser pairing](workshop-sessions.md#local-pairing-http).
- Non-sensitive liveness probes. The sign-in document is self-contained. Neither a generic asset prefix nor a missing path permits serving the release document. The self-contained OBS renderer and scoped integration endpoints below are not workshop pages.

The personal browser's `/api/session/pairing/review`, `/api/session/pairing/approve` and `/api/session/pairing/deny` require a current personal session. Home Assistant ingress mounts neither side. Keep [hosted sign-in](hosted-sign-in.md#one-request) separate. **Approval, linking, invitation issuance and code creation are not public.**

For a protected document navigation, redirect to sign-in with a **relative, same-origin**
return path. Validate before storing and again after sign-in. Preserve legitimate encoded
paths and query state; reject schemes, protocol-relative paths, backslashes, control
characters and encoded escapes. Never include secrets, fragments or a request body.
Fall back to the signed-in home for invalid destinations. Check authorization again
at the destination. Never replay a mutation. Do not redirect APIs, media or streams
to HTML. Missing or invalid authentication is `401`; authenticated but forbidden
is `403`; unknown, uninstalled or deliberately hidden resources are `404`. An
unavailable authority is an error, never evidence of an empty workshop.

## Where to enforce

| Surface | Required decision |
| --- | --- |
| `/`, installed documents, sidebar, Settings, workspace tools, in-app Help pages, search index and Help assets | Host checks an active User or Admin before returning the shell or private content. Respect installed apps, phone restrictions and Admin-only pages. Public site documentation is a different publication. |
| `/api/session/permissions`, `/api/session/profile` | Host validates the session, exact method, profile and grants. A successful check alone conveys no capability. No public session introspection. The old `/api/session/check`, `/api/session/public-api` and `/api/sign-in-policy` routes are gone. |
| `/api/people*`, `/api/identity-providers` | Host enforces the [profile contract](#one-profile-contract). Users may also read one collaborator's name by ID. Only Admins see configured provider details. |
| `/api/printers*`, `/api/printer-models`, media and events | Printers requires a verified User for shared monitoring, including thumbnails, camera streams, snapshots, finish photos and plate images. Owner-only preferences. Require operation for `/controls` and `/plate-cleared`, including automatic camera lighting. Connection tests, timelapses and plate checks require Admin. |
| Printer maintenance | Verified Users and Admins see tasks, log entries and print hours only for printers in their current shared-printer scope. They can log work and mark tasks done; the author and Admins can correct or remove their entries. Only Admins can manage tasks or enter and correct print hours. No device command or readiness check. |
| `/api/settings/home-assistant*`, `/api/home-assistant/*` | Host requires Admin for setup, tests, discovery, bindings and arbitrary entity lookup. Users may read only telemetry bound to visible printers or filament locations. Only Admins can switch outlet power: Home Assistant cannot make a power cut conditional on the printer still being idle. |
| `/api/settings/stores`, `/api/settings/stores/{id}` | Host requires a current local session for list reads and holds the verified Admin grant through add, edit and archive. If supplied, the expected profile must match that session; it never selects the actor. No forwarded role, integration credential or printer scope is authority. |
| `/api/projects/*` | A profile is always required. Keep file decisions in Projects. Give writers a safe destination picker, not access to storage configuration or probes. Require administration for `/storage/settings` configuration and workshop/location policy changes, not for per-project edits. |
| `/api/slicer/*` | Slicer requires User or Admin. [Connected selections](slicer-jobs.md#connected-selections) require shared fleet visibility, not assignment or control (`printer_ids: []` is allowed). Only Admins change shared defaults. Check private job ownership, exact source and save destination separately. No slice grants print rights. |
| `/api/ai/*`, Discover and manufacturer connections | Each owner service checks personal ownership on list, test, use and change, including retries and fallbacks. Users may use shared credential-free local AI; only Admins configure it. Never disclose stored credentials. See [ADR 0027](../adr/0027-one-ai-provider.md). |
| Private `/api/filament/*`, labels and events | Filament requires User for inventory, catalog, imports and stock changes; Admin for climate bindings, proxies, Tailscale, allowlists and client management. |
| `/api/filament/v1/*`, `/spoolman/*` | Filament starts with no clients or allowed addresses. Require [client credentials and scoped tokens](../adr/0021-public-filament-api.md#independent-machine-credentials) or the separate [address policy](../adr/0014-spoolman-compatible-api.md) respectively. Reject browser Origin on Spoolman, recheck open sockets and never accept a human cookie as a machine grant. |
| `GET /api/production/queue` | Production requires User or Admin. Share operational status without granting file access. |
| Production Queue, dispatch and service calls | Production checks submission, ownership, printer access and shared overrides separately. A User can confirm their own job. A service identity can perform only its named operation on the bound job and exact input. Never accept an arbitrary object key, printer command or user-supplied acting profile. |

In the bundle the proxy strips `X-Prism3D-Profile` and `X-Prism3D-Role` **before** authorization. For Projects, forward-auth via `/api/session/profile` supplies exactly one profile UUID and one `user` or `admin` role. Reject missing, duplicate or inconsistent trusted identity. Never forward the browser cookie to Projects or publish internal listeners. Writers use `/api/projects/storage/destinations` without reading configuration or probing credentials.

Mounted Filament authenticates human requests **inside** the bundle using Host authority, not browser headers or another proxy decision. Keep the private socket private. Pass verified identity and a way to recheck it, never an installation key. Standalone hosts enforce the same contract with independent keys and sessions. Filament authorizes integrations directly, without a Host policy probe. Neither a client token, an allowed address nor an OBS link creates a browser session.

Mirror current capabilities in navigation, Settings and controls. Refresh them on sign-in, sign-out and account or grant changes. Clear private views and cached data when the profile changes. An open tab, a bookmarked settings URL and a forged request must all get the same decision.

**Standalone Workspace** uses its host's trusted identity and administrative boundary, not a printer-service dependency. The host must protect page and API requests and forward one verified profile. Shared storage settings and workshop/location policies also require exactly one `admin` role. That role does not grant access to another profile's personal designs or staged files. The standalone web build does not implement sign-in.

**[Standalone Filament](../../deploy/alpha/filament-standalone.md)** mounts the same sign-in host on its own [Host database](../../host/service/migrations/README.md). A fresh install starts with no profiles or credentials. It uses the same [first startup](#first-startup) as the bundle. Bundled Filament uses the Workshop Host.

Standalone Caddy strips identity headers, supplies the client address and removes cookies from integration requests. Keep the service listener private. The local host checks every private request before handing inventory handlers the verified identity. Client settings require an Admin. This is not the [Home Assistant App ingress](https://github.com/prism3d-app/prism3d/issues/491).

## Home Assistant App

`FILAMENT_MODE=home-assistant` is a distinct host, not an option on a local profile. Connecting a self-hosted workshop to Home Assistant for sensors never changes how people sign in. App packaging, including durable QR and NFC destinations, is [#497](https://github.com/prism3d-app/prism3d/issues/497). Do not print an ingress path or embed one in a tag. `PRISM3D_PUBLIC_URL` is a stable public origin for labels, not a source of identity.

- The [disposable ingress package check](ci.md#browser-sandboxes) runs the same Filament image with separate persistent SQLite files for Supervisor-backed Host and inventory. A deployment of this mode must keep both files on private local persistent disk; configure `PRISM3D_HOST_SQLITE_PATH` and `PRISM3D_FILAMENT_SQLITE_PATH` to files in its writable data directory, or explicitly supply a dedicated `DATABASE_URL` and/or `PRISM3D_FILAMENT_DATABASE_URL` for the owner using PostgreSQL. This does not publish a Home Assistant App or enable local sign-in.
- Enable `ingress: true`, `panel_admin: false` and `homeassistant_api: true`. Use the [Supervisor Core proxy](https://developers.home-assistant.io/docs/apps/communication/), not a personal token or a caller-specified endpoint. Keep `SUPERVISOR_TOKEN` on the server: it has administrative power but is not the user. No `hassio_role: admin` or password authentication is needed.
- Never publish `FILAMENT_BIND` (default `0.0.0.0:8099`) or put another reverse proxy in front of it. Only the [Supervisor TCP peer](https://developers.home-assistant.io/docs/apps/presentation/#ingress) `172.30.32.2` may supply ingress requests. The health check is loopback-only. The path prefix is validated for routing; it grants no access.
- The outbound Supervisor API and Core proxy carry `SUPERVISOR_TOKEN` over plaintext HTTP and WebSocket on the [private Home Assistant app network](https://contributors.home-assistant.io/os/supervisor). Browser HTTPS and Core's own TLS do not encrypt this hop. Do not expose the Supervisor API to the LAN or put untrusted workloads on the app network. The documented Supervisor proxy does not offer a TLS endpoint Prism3D can switch to.
- Require [Supervisor 2026.10.4](https://github.com/home-assistant/supervisor/blob/2026.10.4/supervisor/api/ingress.py) or newer. This is the first stable release with [sanitized group forwarding](https://github.com/home-assistant/supervisor/pull/7398). Supervisor validates the session. Its user cache can outlast a role change. For each protected request `prism3d_identity::ingress` checks `/info`, then matches the single `X-Remote-User-Id` and `X-Remote-User-Groups` to an active human from Core's `config/auth/list` over `ws://supervisor/core/websocket`. No local grant cache. Reject unknown, read-only, ambiguous or stale membership and unavailable verification. `system-admin` (including owners) maps to Admin; `system-users` maps to User.
- Only the stable ID identifies the Supervisor user in the [Host profile table](../../host/service/migrations/README.md). Names, browser cookies and forwarded Prism3D headers do not decide ownership. Both roles can maintain stock and use their own AI connections, pending sign-ins and model choices. Only Admins configure shared keyless services, API clients and Spoolman addresses. Inventory notices carry no record contents and the stream reconnects through ingress every 30 seconds.
- Recheck Core after model lookups before sending an invoice, and again before releasing the provider response. For AI settings, credential refresh, API clients and Spoolman addresses, check again after database waits and immediately before commit. A failed check rolls back the transaction. Core cannot participate in a Postgres transaction: a change after the last check cannot stop an in-flight commit or recall a file already sent.
- Browser requests carry `X-Filament-If-Profile` for the profile displayed in the tab. It is a precondition, not a credential. A mismatch refuses the request before a draft or an automatic invoice retry can be submitted under a different account. The App discards open editors when it loses access; switching identity requires a fresh page.
- Machine access is off unless `FILAMENT_INTEGRATION_BIND` names a **separate private socket**. Keep client credentials behind TLS. Only v1 token and scoped operations and the Spoolman-compatible API are mounted there. Spoolman checks the actual peer address; do not put address-translating proxies in front of the allowlist. The Supervisor peer is refused and neither cookies nor forwarded client addresses grant machine access.

**Recovery:** Reopen Filament from the Home Assistant sidebar after a session expires. Ask a Home Assistant administrator to restore an active account and supported group, then open a new session to refresh Supervisor's role. If verification is unavailable, check the Supervisor version, Core connectivity and App permissions, then retry. There is no local setup code, passkey, People page, sign-out or `permissions recover-admin` path. Back up and restore the database and optional settings key together with the same Home Assistant installation; recreating an account with the same name does not transfer personal data.

## Revocation and dispatch

Admission on a new request or reconnect does not itself revoke a running stream.

`GET /api/filament/events` checks each inventory event, including a reset,
immediately before delivery. The bundle rechecks the original Host caller;
standalone Filament uses the exact admitted browser session, not a new cookie
or just a profile ID. These reads do not renew shared idle time. Under ingress
the App rechecks the verified user with Core, retaining the 30-second
Supervisor reconnect. Denial or unavailable verification closes the stream
and drops queued events. A reconnect requires fresh admission. The opening
comment and heartbeat carry no workshop data. Machine clients and Spoolman
do not use this browser stream.

For printer cameras, sharing the source reader does not share a grant.
After waiting for media, check the original source and session before
handing each MJPEG part or WebSocket message to the transport, including
cached headers and frames. Check a fallback against the selected camera,
not against the fallback URL alone. Buddy3D rechecks its personal target;
OBS uses only its own expiring link and selected camera. Refusal or
unavailable authority ends that viewer, not the shared feed or a print.

The cost scales with **delivered** frames per viewer. Each shared camera
delivery reads the Machines selection and checks the current Host session.
Neither check holds a database connection while waiting for the next frame
or writing to the network. Frame-rate limits apply before these checks.
Periodic checks also close quiet streams; they do not authorize the next
frame. Already transmitted bytes cannot be recalled.

For saved printer media, recheck the original session and grant after
preparing the response, including `HEAD` and range metadata. Check again
after reading each body chunk, even the first buffered picture or short
seek. A lost grant or unavailable Host after headers must fail the body,
not report a successful short download. The rule applies to inline and
managed recordings (Admin only) and current job plate images and finish
photos (both roles). It does not change the private encoder's storage
access, stop a recording or delete a clip.

Session and delivery rules apply to the mounted surfaces. The dispatch and
upload-credential requirements below describe the target workflow:

- Do not cache session decisions or private responses across visitors. Use `private, no-store` on browser APIs and private media. The admitting host checks new connections and reconnects. Bind each stream to the exact session and resource. Stop delivery on revocation or expiry; a [change stream](../adr/0020-server-data-and-change-stream.md#end-delivery-on-revocation) carrying only invalidations is not exempt. Follow the [session invalidation rules](workshop-sessions.md#revocation-and-recovery).
- Recheck the Admin's session after equipment probes, Home Assistant authentication and discovery. Use the same transaction to lock the profile and login method and save the configuration. Start the printer session or update the monitor only after a successful commit.
- For [maintenance](https://github.com/prism3d-app/prism3d/issues/1321), use the existing printer-assignment grant, not the live-operation grant. Hold the verified Host grant across the Machines mutation, then lock the saved printer and check entry ownership in Machines. `X-Prism3D-If-Maintenance-Access` is a displayed profile/version precondition, never authority or attribution. Resolve names through Host's collaborator-name endpoint; do not query Host storage from Machines.
- A queued printer control carries the original session, not a grant or a database connection. The worker rechecks the grant version, exact credential and current printer state at dispatch. It holds the authorization locks through the device operation and uses the same transaction for Bambu consent. Cancelled requests still waiting in the queue are dropped.
- Derive the actor from a valid session. Recheck the stored profile and login method, including the specific provider link, not just the presence of its issuer. Invalidate old sessions on privilege changes, suspension or recovery. Reauthorize long-lived streams and stop sending protected data when access ends.
- Check current authority at each write and again before an external effect. Serialize local checks with revocation. For delayed work, verify the submitter's continuing rights to the exact input, the assignment and the confirming person's current rights to that job and printer just before dispatch. A stale confirmation cannot start work. A lost reply is not permission to retry.
- Losing access holds pending work for review. Do not stop an already running machine, erase history or release an uncertain job's [storage reference](README.md#production-reference-protection) as a side effect. Reconciliation remains possible without granting file access.
- A desktop upload credential belongs to one profile, expires, is individually revocable and can only submit prepared files through the dedicated intake. Check its current scope and the profile's submission capability on every use. Reject immediate-start requests. No interactive session, browsing, downloads, scheduling or operation. Suspension, removal or loss of submission rights revokes the credentials; restoring access does not resurrect them. Existing workshop-owned Filament clients are a separate credential class.
- Reject unauthenticated protected API calls with `401`, insufficient authority with `403`, hidden resources with `404`, and stale edits or last-admin conflicts with `409`. Keep protocol-specific API errors. Fail closed on authorization outages. Log actor, action, target and outcome without secrets or file contents.

## First startup

On a fresh local installation, `prism3d-identity` issues a startup code. Redeem it
with a verified local passkey to create the first Admin. A configured provider
can also be linked during setup, but cannot replace the passkey. No nomination,
upgrade or automatic deletion of earlier alpha data. Never enter setup because a
query failed, a provider went offline, the roster is inaccessible or no Admin can
sign in. Do not substitute an empty Host database beside existing owners.

The [setup transaction](workshop-sessions.md#setup-and-invitations) saves the
first Admin, passkey, optional provider link, browser session and durable
initialization marker together with code consumption. After that, an empty
roster cannot enable setup. Only an initialized local Host can issue an operator
recovery code. Missing or contradictory initialization evidence blocks both paths.

## Recovery

Personal recovery replaces local passkeys **only on the same active profile**.
An Admin cannot recover someone else's account. See [revocation and recovery](workshop-sessions.md#revocation-and-recovery) for proposed session, credential and code effects.

If no local Admin can sign in, run `prism3d permissions recover-admin` in the workshop or `filament-service permissions recover-admin` in standalone Filament, privately on the deployment. The command writes a single-use code to standard output. Do not capture or share it. A new command replaces the old code. Within ten minutes redeem it at the configured address with a new passkey or an unused provider account. This creates a **new** Admin. It never reopens setup or transfers private data. Existing profiles and grants remain; review them after recovery. If the address cannot enroll passkeys, fix the address or restore a provider first.

Serialize changes to grants, profiles and login methods under one consistent lock order. Recheck the actor and the resulting set of usable Admins before commit. Count only active Admins with a passkey usable at the current origin or an enabled provider link capable of [direct proof](workshop-sessions.md#lifetimes-and-proof). A remembered browser, pending invitation or recovery code alone is not a sign-in method. Reject removal, suspension, demotion or credential changes that leave none. A deployment change that disables the last provider requires recovery, not anonymous access.

## Verification before enforcement

Run the following acceptance checks against disposable SQLite and PostgreSQL owners
where supported, with simulated providers and machines. These are obligations for
implementation, not claims of passing behavior. For every protected class exercise
signed-out, active User, Admin, stale and revoked access. Check denial of side effects
as well as response content.

| Decision | Fixture and owning suite |
| --- | --- |
| Private from startup, invalid origin and return path, missing or duplicate evidence, two setup attempts, provider failure | `prism3d` integration `sign_in` and `passkeys`; bundled Playwright `returns.spec.ts`, `passkeys.spec.ts` and `workshop.spec.ts` through the real proxy, desktop and phone. |
| Concurrent last-Admin changes, invite withdrawn during sign-in, printer scope, unchanged private credentials, direct grant and delayed operation denial | `prism3d` integration `workshop_permissions` and `passkey_devices`; browser `people.spec.ts`. Race a queued operation against sign-out. Verify one authorized confirmation, no queue jump and no unexpected machine command. |
| Sessions, Help assets, direct media, stale tabs and streams | Host web `release-access` and shared runtime `session` tests; bundled Help/navigation, `printer_events`, `camera`, Filament change stream and two-browser tests. Expire or revoke while connected, not just on reconnect. |
| Library and standalone parity | Projects Library and `projects-access.owner.browser.ts`: both roles can edit shared work, neither gets another's private note, staged file or printer rights. Test direct service and proxy denial plus fresh/invalid storage. |
| Scoped integrations | `camera` overlay access/token tests and `streaming-overlays.spec.ts`: missing, wrong-printer, expired and revoked links, changed camera and no shell access. Filament `public_api`, `spoolman`, `application` and `inventory`: empty allowlist, no clients, explicit registration, wrong scope, revocation and independent API denials. |
| Supervisor | Filament ingress fixtures and `e2e/run-ingress.sh`: direct requests, missing or stale identity, group changes, Core outage, credential separation and no local setup route. |

The [#1422 trial](https://github.com/prism3d-app/prism3d/issues/1422#issuecomment-8151391485)
exercised both Filament owner engines and an all-SQLite restart, not this new
contract. Its upgrade plan is superseded. No additional workshop role or
integration exception is required. The OBS grant decision above retains
explicitly authorized links, not uncredentialed monitoring.
