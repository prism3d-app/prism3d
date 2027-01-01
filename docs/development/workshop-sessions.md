# Passwordless workshop sessions

The Host owns sessions, credentials and approvals for one [verified installation](workshop-connectivity.md).
A browser session is not a physical device or a passkey. A synced credential
can establish several sessions. A browser does not get a permanent second
credential just because someone chose to remember it.

Local Hosts implement personal and shared sessions, explicit idle renewal,
[browser management](#acceptance-evidence), and [local pairing](#local-pairing-http)
for a shared session or a new passkey. Pairing uses a personal browser at the
same origin, not the optional hosted broker. Supervisor ingress does not mount
these local controls. See [People and permissions](workshop-permissions.md#one-profile-contract)
for workshop-wide membership; browser management controls only one's own sessions.

The broader [#1448](https://github.com/prism3d-app/prism3d/issues/1448) design
also specifies proof and revocation across protected surfaces and after restore.
The [implementation evidence](#acceptance-evidence) below identifies the
landed Host behavior; the verification plan is not a claim of coverage for
every stream or release composition.

## Lifetimes and proof

Use server time. At or beyond a deadline the proof is invalid, including at
commit. The Host returns deadlines to the UI; browser clocks and countdowns
never extend them.

| Item | Lifetime and behavior |
| --- | --- |
| Personal, explicitly remembered | 14 days absolute from sign-in, not rolling. Persist the cookie no longer than the server deadline. Valid return needs a current record. |
| Shared, default for returning sign-in unless explicitly remembered | Session cookie only, 15 minutes idle, 8 hours absolute. Warn two minutes before idle expiry. Explicit **Stay signed in** while valid resets idle only. Never persist an account hint, method, enrollment or private draft on this browser. |
| Direct proof | Five minutes from a successful interactive passkey or verified fresh provider authentication for the same profile and action. An existing session, silent provider SSO, refresh, approval or browser unlock alone is insufficient. If a provider cannot attest freshness, use a passkey or personal recovery instead. |
| Sign-in ceremony / shared approval / hosted request | Five minutes, bounded by any shorter parent deadline. No extension on retry. |
| Initial setup | One current server code until replaced at startup or consumed. Available only before initialization. |
| Invitation | Seven days, one new User. |
| Add a passkey / operator recovery | Ten minutes each, distinct purposes. |
| Personal recovery | Single use until replaced or revoked; show once for offline storage. |

Only deliberate foreground activity associated with an authenticated action
resets shared idle. Polling, background sync, reconnects, media and open tabs
do not. Server checks still apply on restore, including browser session restore.
Closing a tab is **not** logout. On expiry require new proof, never renewal
using an old cookie. On a shared computer, use a removable authenticator,
browser-supported cross-device passkey or session-only approval. Never
start a persistent provider session there on the person's behalf.

### Host records

Use the same semantics on SQLite and PostgreSQL:

- Issue an independent random session secret on each successful authentication.
  Store its digest and a separate non-secret management ID, installation, profile,
  grant version, exact passkey or provider link, mode, creation, last activity,
  absolute deadline, direct-proof time and revocation state. For approval-only
  sessions retain the approving credential reference and no direct proof.
  No browser fingerprint. Labels and last-use times are owner-only hints.
- Use a host-only, HttpOnly, SameSite=Lax, path `/` session cookie, Secure on
  HTTPS. Restrict the HTTP exception to configured on-host localhost. Reject
  duplicate cookies. No bearer in URLs, browser storage APIs, logs, session
  previews or tab messages. Check exact origin and CSRF proof for mutations;
  external callbacks use their own state and browser binding. Rotate the
  session secret on sign-in and privilege reauthentication.
- Separate pending requests from sessions. Store an opaque ID, digest of
  requester proof, installation, origin, action, tab binding, deadlines, state
  and any profile, grant version, issuer and approving session references.
  Store only hashes of purpose-specific codes. Never log request secrets.
  Limit attempts per installation, requester and challenge. Use uniform
  invalid-code errors. Expire abandoned state and prevent replay through its
  full validity window.
- On a protected read or write check the session record, exact method, active
  profile, grant version and applicable [permission](workshop-permissions.md).
  Do not authorize from a cookie alone. For sensitive changes require fresh
  direct proof on a personal browser: adding or removing credentials, linking,
  approving access, creating backup codes, ending other sessions and managing
  access. A shared browser cannot perform those operations. Always permit
  ending the current session.

## Setup and invitations

```mermaid
flowchart TD
    S["Uninitialized Host issues startup code"] --> P["Check setup purpose and verify local passkey"]
    P --> C["Commit first Admin, passkey, optional provider link, initialized marker and code consumption"]
    C --> A["Initialized: never issue setup again"]
    A --> I["Admin issues a User invitation"]
    I --> V["Recipient verifies a new credential"]
    V --> U["Commit User, credential and invite consumption"]
    V --> X["Withdrawn, expired, linked already or inviter no longer authorized: refuse"]
    P --> Y["Competing setup won: return to sign-in"]
```

Opening a link, checking a code or issuing options never consumes it. Keep
invitation secrets out of query strings, referrers, analytics and logs. Use a
verified-origin fragment, remove it immediately with history replacement and
submit only by same-origin POST. Offer manual entry. Never redeem automatically
from a preview or silently replace a signed-in account. No third-party content
on redemption pages. Cancellation discards the ceremony, not an unused invite.
Prompt cancellation or a failed transaction leaves the code usable until expiry
or withdrawal. Use a trusted personal browser for setup, joining with a new
credential and recovery. The first Admin must enroll a local passkey even
after online verification so they can return during a provider outage.
Invited Users need a local passkey if their provider cannot establish fresh
direct proof. Verify any required passkey **in the same enrollment** before
consuming the code. Cancellation must not leave a partial provider link.
Keep at least one direct-proof method. Offer a personal backup after setup or joining.

### Invitation links

`POST /api/people/invites` returns the manual code, expiry, ID and a link built
from the configured public origin, never a request header. If the origin is
unavailable the link is null. The pending list has no code or link. Treat the
whole link as a secret: the fragment contains the same code, not a second
credential.

`GET /login/invite` always serves the public sign-in page in a release, even
with a current session or one configured provider. Do not redirect this GET:
browsers can carry the fragment to the next page. Remove the fragment before
network activity, check the configured origin and send the code only in the
body of a same-origin POST. `POST /login/invite` reports whether the invitation
can be used or this browser is already signed in. It never issues a session,
reserves the code or changes the roster. A withdrawn or spent code is
indistinguishable from an unknown one.

Check again at enrollment. A passkey or provider invitation cannot replace
a session that appeared during the prompt. A cross-site provider form POST
can omit the browser’s `SameSite=Lax` session cookie. For that return, the
Host carries the response in a short-lived, path-scoped HttpOnly cookie and
redirects to `GET /login/invite/return` for the session check. The original
provider state, browser binding, expiry and single-use checks still apply.

### Configured provider setup

The Host binds the code purpose before the provider redirect. For first setup,
the verified callback returns to `/login` with a correlation ID, not a session.
Only a short-lived HttpOnly cookie scoped to `/login/passkey/setup` carries the
sealed confirmation. The ID alone cannot request registration options. A new
prompt can replace the single-use WebAuthn challenge without extending the
five-minute confirmation. Both POSTs require the configured origin.

The Host rechecks the live startup code and requires the matching confirmation
and registration before committing. An existing provider link cannot turn
this flow into a returning sign-in. The session uses the local passkey, so
removing the provider later does not invalidate that session. This does not
change invitation or operator recovery redemption.

## Pairing

```mermaid
flowchart TD
    R["New browser chooses session only or add passkey"] --> W["Pending request bound to browser and tab"]
    W --> M["Personal browser scans QR or enters matching code"]
    M --> A["Verify workshop, action and code; prove identity and approve"]
    A --> T["Session only: original browser consumes approval for a shared session"]
    A --> K["Add passkey: original browser verifies new credential"]
    K --> E["Commit enrollment and consume approval"]
    W --> X["Cancel, deny or expire: terminal, no access"]
    A --> X
```

The QR identifies a request, not a bearer grant. A typed comparison code
selects the same request. Show the action and installation on both screens.
Never approve on scan alone. Only the requesting tab with the original browser
proof can finish. A new request never silently replaces one in another tab.
Bind the approval to the approving profile, session, exact credential and grant.
Recheck them at consumption. Denial, sign-out, suspension or revocation before
commit invalidates the approval. Do not upgrade a session-only approval to
enrollment. When a passkey is already synced, offer normal sign-in instead.

### Host pairing records

The local `sign_in::pairing` store implements request and decision handling.
At the verified origin, start
one five-minute request with two independent random 32-byte values: a Host-only
browser cookie per request and a proof held in memory by the requesting tab.
Only the rate-limit cookie is shared between requests. Bind the digest of
the two proofs to the request UUID and
purpose (`session` or `passkey`). Scope reads and writes to the configured
origin and the session-key installation. Never return either proof to the
approving browser.

The two-group comparison code is a selector, not a credential. Both QR and
manual lookup must use the personal browser's authenticated review step.
Keep the reviewed request, personal session and one-use WebAuthn challenge
together on the Host. Show the address, action and code before accepting an
explicit decision. Approval needs a fresh assertion for this review, even
if the person just signed in. The assertion does not refresh the approving
session. Denial requires a current personal session but no passkey. The first
decision wins; the original tab can cancel even after approval, before consumption.

An approval references the exact confirmation passkey and the original
browser session, whose profile, sign-in method and grant version are
immutable. A status read rechecks that authority
and returns no identity. **Never authorize from status.** Redemption must hold
that same authority, check both requesting proofs and the purpose, and consume
the still-live approved row in the transaction issuing the shared session or
registering the passkey. A cancelled or denied row is never reopened.

Fixed one-minute windows allow 60 starts per installation and five per browser,
120 code lookups per installation and ten per profile, and 90 authenticated
status or registration-options reads per request. Unknown codes count too. Limit successful lookups to five
per challenge over its lifetime. Cancellation needs no polling budget. Keep
only digests for codes, bindings and counter keys. New starts prune expired
requests; counter writes prune expired windows. Neither table's rows belong
in a snapshot.

### Local pairing HTTP

These are JSON POSTs to the configured workshop origin, with
`X-Workshop-Pairing: browser`. Never place proofs, assertions, credentials
or handles in a URL, persistent browser storage, logs or tab messages.
The Host responds with `private, no-store`. No online service participates.

1. `/login/pairing/start` takes `purpose` (`session` or `passkey`) and
   `tab_proof` (32 random bytes, unpadded base64url). The 201 response
   gives `id`, `purpose`, `origin`, `code`, `expires_at`, `remaining_ms`
   and the locally
   rendered `qr` (`url`, `size` and `path`). The URL names only
   `/settings?view=approve-browser` at the verified origin and carries
   the matching code in a fragment. Settings removes the fragment before
   looking up the request; opening the review never approves it. Keep the
   original tab open. The Host sets a separate five-minute HttpOnly,
   SameSite=Strict proof cookie for this ID, Secure on HTTPS. Starting in
   a second tab doesn't replace the first tab's proof.
2. The remaining `/login/pairing/` operations take `id`, `purpose` and
   `tab_proof`. `status` returns only `state`. `cancel` ends a pending or
   approved request (204); it never ends a completed session.
3. In Settings, `/api/session/pairing/review` accepts `code` and returns
   the normalized code, origin, purpose, deadline, `remaining_ms`, a one-use `review` handle
   and `options` for the confirming passkey. If `options` is null the
   person can still deny. `/api/session/pairing/approve` accepts `review`
   and the `credential` assertion; `/api/session/pairing/deny` accepts
   `review` alone. Both return 204 without signing anyone in. A restart
   discards these in-memory reviews; look up the code again while live.
4. Only after approval, a `passkey` request uses `/login/pairing/options`
   to get `publicKey` and a sealed `ceremony`. Add `ceremony` and the new
   registration `credential` to `/login/pairing/complete`. A `session`
   request skips options and sends neither extra field. The 204 response
   sets the session cookie only after commit. The shared session uses the
   confirmation key as its method, has no direct proof and is not remembered.
   Enrollment opens a personal session on the same profile with the new key.

On 401, the approving browser must sign in. On 403, check the origin,
browser and proof. A 409 `signed_in` never replaces a current session.
On 410, return to sign-in or start a new request. Respect 429 limits.
The countdown uses the Host's remaining duration, not a browser comparison
against the Host's wall clock. Transient status failures retry with bounded
backoff within that window. A lost completion reply triggers a read-only local
session check; the browser never automatically resends completion.
After an uncertain completion, check the browser's session before starting
over. Do not automatically repeat completion or mint a second cookie.

## Revocation and recovery

```mermaid
flowchart TD
    P["Owner saves a personal backup code"] --> V["Verified workshop: present code and register replacement"]
    V --> R["Commit replacement, consume code and invalidate lost access"]
    R --> N["Fresh personal sign-in; offer a new backup"]
    O["Operator issues a separate emergency code"] --> A["Verify an unlinked credential"]
    A --> C["Consume code and create a new Admin, never assume an old identity"]
    V --> F["Invalid, suspended, cancelled or failed: no change"]
    A --> F
```

| Event | Atomic effect |
| --- | --- |
| Sidebar **Sign out** | Revoke the current session and its unfinished approvals, clear the cookie and stay signed out. The shell waits for Host confirmation before clearing the visit and navigating. A refused or unreachable request can be retried; if navigation is interrupted after confirmation, the cleared shell offers a sign-in link. No redirect straight back to a provider. |
| Revoke other browsers in Settings → General | End one or all **other** sessions for this profile. Keep the current browser, passkeys and links. A shared session sees only itself and cannot revoke others. |
| Remove a method | Revoke every session and pending operation using that credential, including synced copies. Do not delete unrelated methods or profiles. |
| Change access or suspend | Increment `access_version`, end target sessions, cancel pending approvals and revoke codes issued by or for that profile. Restore only explicitly approved grants and require fresh sign-in. Withdrawal of one invite alone does not remove a joined User. |
| Remove profile | End all access and revoke its codes and methods. Never transfer its identity or personal data. |
| Replace backup code | Invalidate the previous one, including unfinished recovery attempts. |
| Redeem personal backup | Replace lost local passkeys, invalidate old sessions, outstanding codes and pending requests and advance the version. Keep current grants and provider links; never lift suspension. Allow a recovered owner to disconnect a lost hosted link after fresh local proof. |
| Redeem operator code | Only for an initialized installation. Reissuing invalidates the prior operator code. Create a separate Admin; never reopen setup or grant access to another person's credentials. |

For all diagrams, the Host rechecks proof and purpose at the final transition.
Use a single transaction for the outcome and consumption. Serialize roster and
last-method changes first, then affected profiles in stable ID order, then
credentials, sessions and requests. Use a writer transaction on SQLite and
ordered locks on PostgreSQL. Recheck the [last usable Admin](workshop-permissions.md#recovery)
and require another usable method before removing one's last method. Never hold
a transaction across a prompt or external provider call. A single conditional
transition wins races with withdrawal, cancellation, timeout and duplicate
completion. If a reply is lost, re-read authenticated state or start a fresh
sign-in. Do not reissue a consumed secret or create a second profile.

Invalidate subscriptions to the revoked session and check current authority
before each protected delivery, reconnect and delayed side effect. Drop queued
data after denial. Never rely solely on a long stream timeout. Already delivered
bytes cannot be recalled. Notify same-origin tabs without secrets. On logout,
expiry or profile change, clear private views, queries, object URLs, media and
pending retries. Ignore late responses from prior session generations. On
history restoration, hide private content until revalidated. No automatic
replay of a write or transfer of a draft across profiles.

The release shell retires a visit on persisted `pagehide`, before the browser
freezes the document. It drops the page, open work and runtime session, and
waits for `pageshow` and a fresh permission read before placing a new page.
Even an identical profile and grant cannot prove that the same session
survived. This differs from a brief verification outage during an active visit,
which hides the page and allows a retry.

The local sign-in entry sends a fixed, data-free `BroadcastChannel` message
on the Host's `/login?stay=1` logout landing, not while the form POST can
still fail. Other tabs end the visit and go to sign-in without automatically
starting a provider. The signal grants nothing. Focus, history and periodic
checks still apply when a message is missed or channels are unavailable.
Supervisor ingress does not listen for local sign-out.

Exclude session and pending proof material from backups. On restore invalidate
all prior sessions, approvals, invitations and recovery codes, including those
recorded as unused in the snapshot. Require fresh proof and replacement backup
codes; use operator recovery if necessary. A normal restart is not a restore:
keep unexpired personal sessions after validation, but cancel unfinished ceremonies.

## Acceptance evidence

The Host's [browser session store](../../crates/identity/src/browser_sessions.rs)
now has paired SQLite and PostgreSQL migrations, separate secret digests and
management IDs, idle and absolute expiry, and per-browser revocation. A read
does not renew the idle deadline. The store takes an existing Host transaction
for mutations and does not grant access on its own. Host snapshot tests verify
that session rows are not exported. Release sign-in issues an opaque cookie
after committing the session. The Host refuses the old sealed session format,
so browsers signed in before the cutover need to sign in again. Returning
passkey and hosted sign-in issue a shared session unless the caller explicitly
opts in to remembering the browser. The passkey options request binds that
choice to the ceremony. Setup, enrollment and directly configured providers
do not use the returning sign-in checkbox. Shared sessions cannot change
membership or manage credentials, even when the profile has the Admin role.

The local Host exposes `GET /api/session/browser` for the current browser's
mode and deadlines, with no identifiers or bearer. It is a read and never
renews idle time. The permission preview's `X-Prism3D-Browser-Mode` header
comes from the same admitted session as the grant. CAD uses it to allow
browser-local drafts and remembered edit locks only on verified personal
browsers. Shared and unverified browsers keep open edits in memory and can
still explicitly save a revision to Library.

In **Settings → General → Your sign-in**, `GET /api/session/browsers` lists
`current` and `others`. Each row contains a non-secret management ID, mode,
sign-in time, effective deadline and a method label, not a device fingerprint.
Only live sessions of the caller's installation, profile and grant version
with a still-valid credential appear. A shared browser sees only itself.
Neither the Admin role nor a management ID grants access to another profile.
These local routes are not mounted for Home Assistant ingress.

`POST /api/session/browsers/revoke` requires the configured origin,
`X-Prism3D-Session-Action: sign-out-others` and fresh personal passkey proof.
Send the reviewed `current` ID and either `scope: "one"` with `id`, or
`scope: "all"` with `ids` naming the complete set of other sessions shown.
The Host locks the profile before the credential and session, rechecks the
selection and commits the revocations together. A stale selection returns
409 `browser_list_changed`: reload the list and ask again. A 401 `signed_out`
ends the visit. Only 403 `fresh_sign_in` asks for renewed proof; a refused
origin or action returns 403 `invalid_action`. A 204 changes neither the current cookie
nor any passkey or provider link. Only sidebar Sign out ends this browser.

Settings → General → **Your sign-in** uses `GET /api/people?scope=self`.
The Host limits that response to the caller and omits invitation rows even
for an Admin. Personal credential changes still use the owner-only device
routes; live browser access and recent proof are checked there, not inferred
from which buttons the UI shows. The personal visit is not available through
Home Assistant ingress.

`POST /api/session/browser/extend` requires the configured
origin and the non-simple `X-Prism3D-Session-Action: stay-signed-in` header.
It rechecks the current grant and credential and locks the same session before
advancing idle time. It cannot extend a personal browser, revive an expired
or revoked session, or move the absolute deadline. The API changes neither
cookie nor direct-proof time. The signed-in shell reads that window and uses
the Host response's `Date` header to schedule a warning. Only the explicit
**Stay signed in** button sends the renewal request. When idle reaches the
absolute limit, the shell offers sign-out but no renewal. A local countdown
does not authorize anything; the Host still decides whether to deny access.

Admission rechecks the stored session, current grant and exact sign-in method.
Cookie-based write rechecks apply the same configured-provider and issuer
binding and hold the session after the profile and credential. Sign-out
revokes the presented browser only and refuses a cross-origin request. A
successful sign-in replaces that browser's previous proof in the same commit.
A direct provider callback does not establish recent proof: ambient provider
SSO cannot attest to an interactive authentication.

Local pairing is exercised by the [Host HTTP tests](../../crates/identity/src/sign_in/browser/tests/pairing/http.rs)
and the [packaged-owner browser proof](../../e2e/owner-pairing.ts).
The [#1420 trial](https://github.com/prism3d-app/prism3d/issues/1420#issuecomment-8151354235)
confirmed local passkey return and recovery but found a persistent cookie on a
shared browser. It did not implement this session store. Use clock-controlled
Host tests on both databases at each deadline (just before, equal, after).
Race grant changes and cancellation with redemption and dispatch. In bundled
Playwright, exercise two browsers using one synced credential, separate tabs,
logout followed by restore, blocked provider access, live stream revocation,
QR and manual entry, wrong purpose and lost replies. Prove a shared session
has no persistent cookie or saved method, cannot mint another grant and is
denied server-side after timeout even with an old cookie. No physical device
or real account required. The timeouts above are the design defaults.
