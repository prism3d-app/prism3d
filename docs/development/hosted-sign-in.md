# Optional Prism3D Identity

Workshop implements an optional outbound approval exchange with a separately
configured **Google and GitHub** broker. See the
[operator runner](hosted-sign-in-operator.md) for static registration and test
setup. Stock Compose and Helm do not enable it or provision a broker.
Local passkeys, [local browser pairing](workshop-sessions.md#pairing) and
directly configured providers do not depend on it. Home Assistant ingress
does not participate.

The Prism3D-operated public service and its registration and operations are
the [#1449](https://github.com/prism3d-app/prism3d/issues/1449) target, not
implied by the compiled routes. Test provider endpoints are test-only.
A fixed hosted callback and an authenticated outbound exchange do not
require a public listener on the Workshop. Never proxy Workshop traffic
through Identity.

## Trust and registration

| Owner | Retains | Never supplies as authority |
| --- | --- | --- |
| Workshop Host | Installation ID and private authentication key, verified origin, local profile and link IDs, link version, pairwise subject, local invitations, return destination and sessions | No upstream credentials. Local role and printer scope never come from Identity. |
| Prism3D Identity | Installation public keys and verified origin, provider registrations and secrets, upstream identity mappings, opaque account ID, pairwise subjects, signing keys, revocation state and short-lived requests | No local roles, roster, keys, invitation or recovery codes, return path, printer data or browser session. |
| Provider | Its own user authentication and recovery, consent and application registration | A provider email, display name or successful login is not workshop membership. |

The operator explicitly enables Identity from the trusted deployment environment.
Use the [verified HTTPS origin](workshop-connectivity.md#first-contact), not a LAN
IP, an asserted host header or an installation display name. Managed HTTPS and
Identity are independent choices. Verify control of the managed registration or
use a domain-control challenge for operator HTTPS, without contacting a private
URL from the hosted service. No hosted approval for an unverified origin. A
purely local installation need not register.

Generate the installation authentication key locally, distinct from TLS, DNS
registration and session keys. The service issues a one-use challenge over
HTTPS and verifies possession of the registered key. Bind the immutable
installation ID to that public key and exact origin. Use a maintained library
for signed client authentication with a fixed algorithm policy, key ID, exact
endpoint audience, short expiry and one-use assertion ID. Do not ship a shared
installation secret. No arbitrary issuer, discovery or key URLs from requests.

To rotate, prove control of the current and replacement keys, register the new
key, stop new requests under the old one and retire it after pending requests
expire. On compromise revoke immediately and cancel pending work. If the old
key is lost, require independent operator recovery and origin verification;
possession of a name alone must not reclaim the installation or its links.
Without continuity, register anew and relink from fresh local proof. Changing
the origin cancels pending requests and requires reverification. For Identity's
own signing keys, publish the next verification key before use; pin the issuer
and its key-set location. Refresh once on an unknown key, then refuse. Retain
previous keys only through valid outstanding results unless revoked.

## One request

Use separate requests even in two tabs of the same browser. This is an
installation approval flow, not a request for Google or GitHub to implement a
device grant. All messages use authenticated HTTPS.

1. **Start locally.** The Host issues a pending operation for `setup`, `join`,
   `sign-in` or `link`. Bind a fresh request ID and nonce to the
   installation, exact origin, purpose, initiating browser cookie and a separate
   per-tab proof kept only for the pending operation. Keep the code reference,
   profile/version preconditions and validated destination local. Require direct
   local proof for link changes. Use a five-minute absolute limit or the shorter
   remaining parent deadline. Do not overwrite one browser-wide state slot.
2. **Request approval.** The installation authenticates outbound and registers
   the ID, nonce, origin, purpose and expiry. Identity returns a hosted address
   with an opaque public request handle and a matching comparison code. Never
   put the redemption secret, local credentials or invitation in that address.
   Keep the original tab waiting. A copied link or comparison code cannot redeem.
3. **Verify online.** Identity binds the provider ceremony to this request and
   the hosted browser. Use a fresh state, PKCE S256 and issuer-specific fixed
   callback for each attempt. The user verifies the online account, exact
   workshop hostname, matching code and requested action before explicit
   confirmation. Decline on a mismatch. Never approve on navigation, QR scan
   or provider return alone. A stale signed-in provider account is not fresh
   proof for linking; confirm control of the intended account.
4. **Retrieve outbound.** Only the original installation can poll or redeem,
   using fresh client authentication. Respect retry intervals and back off on
   errors without extending expiry. The signed, short-lived result contains
   the fixed issuer, installation audience, installation-specific subject,
   verified provider kind (`google` or `github`), request ID, nonce, origin,
   action, issued/expiry times, unique result ID and authentication time when
   verified. The provider kind labels a local link; it does not grant access
   or identify the upstream account. No browser relay of that assertion.
   Verify all fields and signature before use. Refuse unknown, expired,
   cancelled or mismatched results. Polling alone never creates a local session.
5. **Finish locally.** Require the initiating browser and tab proofs, check
   the action-specific conditions below and [consume atomically](workshop-sessions.md#revocation-and-recovery).
   Only the Host may issue its own session. Return to an authorized local
   destination. No callback or workshop approval can perform a second action.

```mermaid
flowchart TD
    P["Pending approval"] --> A["Confirmed by online account"]
    A --> B["Bound result retrieved by installation"]
    B --> C["Original tab proves possession; Host rechecks access"]
    C --> D["Commit one local outcome"]
    P --> X["Denied, cancelled or expired"]
    A --> X
    B --> X
    C --> R["Local authority changed: refuse"]
```

Use one terminal outcome per request. Duplicate polls may retrieve the **same**
unexpired result for the same authenticated installation until acknowledgement;
never mint another approval. Atomically record consumption locally with the
profile/link change and session. Acknowledge only after commit. On loss of a
reply, reconcile by request ID; if a session cookie was lost, require fresh
sign-in rather than returning a bearer again. Cancellation wins before local
commit, not after. Expire pending state and retain replay markers through the
acceptance window. Bound retries, rate-limit starts and approvals, and never
log codes, callback queries, tokens, secrets or full assertions.

## Subjects and account changes

Map `(provider issuer, stable provider subject)` uniquely to one hosted account.
Use an opaque, stable, distinct [pairwise subject](https://openid.net/specs/openid-connect-core-1_0.html#SubjectIDTypes)
per account and installation. Local uniqueness is `(hosted issuer, pairwise
subject)` within that installation, not email, display name or IP. Adding a
second upstream method requires fresh proof of both accounts. Do not silently
combine accounts. A direct Google login and a hosted Google login are different
issuers to the workshop.

| Action | Local decision at completion |
| --- | --- |
| Sign in | Require an active exact link and current profile. Unknown identity needs an invitation or explicit linking; no automatic signup. |
| Setup / join | Require the corresponding current local code, authority and [local enrollment checks](workshop-sessions.md#setup-and-invitations). An already linked identity cannot create a duplicate or spend the code. First setup requires a local passkey for the Admin; an invitation creates a User. |
| Link | Require current personal session, fresh proof of this profile and online account, and matching local version. Attach only to this profile. Refuse conflicts without revealing the other profile. |

Disconnect is not a hosted approval purpose. It is a local Workshop action
with the same local passkey requirement whether the provider is up or down.
See [architecture review #17](https://github.com/prism3d-app/prism3d-architecture/issues/17).

### Personal link endpoints

On a hosted-enabled Workshop, `GET /api/session/hosted-links` returns only the
current profile's opaque local link IDs, their verified Google or GitHub
labels, and an advisory `fresh_local_proof` flag. The label comes from the
signed Identity result, not the browser's provider choice. Existing unlabeled
links return a `null` provider until a successful hosted sign-in supplies it.
Listing does not contact Identity or return provider account identifiers,
names, or subjects. Even an Admin cannot list another profile's links.

Deploy the Identity and Workshop versions that support the `provider` claim
together. Older results lack it and older Workshops reject unknown claims;
mixed versions cannot finish a hosted approval. Local passkey sign-in does
not depend on the broker.

The `options`, `start`, `poll`, and `cancel` POSTs beneath that path use the same
same-origin action header, per-attempt browser cookie and tab proof as hosted
sign-in, but cannot operate on sign-in or enrollment attempts. The browser
cookie is issued at `start`. Settings sends `X-Filament-If-Profile` as a
precondition, never as proof of identity.

`start` requires a recent local passkey on a remembered browser. When the
session does not already prove that, `options` takes `provider` and `tab_proof`
and returns `publicKey` and an opaque `ceremony`. Settings requests a WebAuthn
assertion for this profile and passes `proof: { ceremony, credential }` with
the same provider and tab proof to `start`. This proof is for linking only.
It does not replace the session or refresh authority for unrelated actions.
Completion rechecks
the exact session after Identity's explicit **Link online sign-in** approval.
`poll` returns `202` while waiting and `{ "linked": "<local link ID>" }` on
success. Success clears only the attempt cookie, not the current session.
The initiating tab can cancel locally even after signing out or losing the
connection to Identity.

After confirming which link to remove, Settings can send
`DELETE /api/session/hosted-links/{link}` with the same origin and action
header. This requires a fresh local passkey session, not a new hosted approval
or a call to Identity, Google or GitHub. A missing or foreign link returns the same `404`. Success reports
`{ "ended_browsers": <count> }` for this Workshop without setting a cookie.

Identity can correlate online login times, installations, network addresses
and linked provider accounts even with pairwise subjects. A compromised broker
could impersonate a linked identity. Limit access to those records; do not
collect provider profiles, email addresses or workshop activity. Discard upstream
tokens after identification. Local disconnect disables the affected link and
rejects old pending approvals without contacting the broker. This is separate
from upstream revocations, which can only be applied locally once received.
A provider outage stops new hosted approvals, not working local sessions,
local passkeys or local recovery. Never admit an unverified visitor.

### Provider boundary

- [Google OIDC](https://developers.google.com/identity/openid-connect/reference):
  fixed web client and exact HTTPS redirect, `openid profile`, nonce and validated
  signature, issuer, audience, expiry and subject. Keep `sub`, not profile claims.
- [GitHub OAuth](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps):
  separate web registration and fixed HTTPS redirect, no repository or email
  scopes. Exchange server-side and fetch the authenticated user on each login.
  Use numeric `id`, not the mutable login. Do not infer fresh authentication
  time from an OAuth callback. Without verifiable freshness, use the
  [local enrollment rule](workshop-sessions.md#setup-and-invitations) for
  initial setup and joining. For linking, require a fresh local proof and
  a new, action-bound online verification of the intended subject, not an
  ambient hosted session alone.
- Rotate upstream client secrets at Identity with a tested replacement before
  retiring the old one. Keep operator configurations in the deployment, using
  the workshop's own callback and no Identity service dependency.

## Acceptance vectors

Use two disposable installations A and B at identical private addresses with
different keys, names and roles, two tabs and simulated Google/GitHub issuers.

| Input | Expected observable outcome |
| --- | --- |
| Same hosted account, Home Admin and Club User | Different subjects and local IDs; revoking B leaves A unchanged. |
| A's result at B, wrong issuer, nonce, tab, purpose, origin or expired request | No session, invitation consumption, link or profile write. |
| Two tabs start and complete in reverse order | Independent outcomes and destinations. A change of signed-in profile invalidates stale local intent; never silently switch users. |
| Withdraw invite or demote issuer during approval | No local enrollment, even after upstream success. |
| Duplicate redemption, lost acknowledgement, cancellation during poll | At most one committed outcome, no second profile or replacement bearer. |
| Rotate key, disable method, suspend profile or restore an old snapshot | Reject stale proofs. No resurrection of revoked sessions. |
| Provider or Identity unavailable, wrong account, conflicting link | Explain retry, cancel or local recovery without exposing membership. Fresh local sign-in still works at a trusted origin. |

The [#1416 fixture trial](https://github.com/prism3d-app/prism3d/issues/1416#issuecomment-8151794026)
tested today's callback, not this broker. Exercise these vectors in Identity
contract tests, Host `sign_in` integration tests and bundled Playwright before
shipping. No live registrations required. Production service ownership,
provider approvals, retention policy and key custody need operational review
before launch; they are not prerequisites for local sign-in.

## First server-only increment

The deployment-configured providers are not an implementation of this exchange.
They use the workshop's callback, client registration and issuer/subject links.
Keep their callback and local passkeys working unchanged. Tests for a direct
provider outage or a withdrawn invitation at its callback are regression
coverage, not evidence of hosted approval.

The Workshop's `prism3d_identity::hosted_approval` exchange takes an already
verified registration and a pinned broker issuer, poll endpoint and key set.
It does not register a workshop, discover keys or enable a sign-in route. The
exchange uses compact ES256 JWTs with exact `kid` selection and separate types
and keys for each direction:

| Direction | JWT type | Claims |
| --- | --- | --- |
| Workshop authenticates each poll | `prism3d-installation-poll+jwt` | `iss` and `sub` are the registered installation ID. `aud` is the exact HTTPS poll endpoint. `request_id` identifies the operation. Use fresh `jti`, `iat` and `exp`; limit to 30 seconds or the request deadline, whichever comes first. |
| Broker returns confirmed proof | `prism3d-approval-result+jwt` | `iss` is the pinned broker issuer. `aud` is the installation ID. `sub` is its pairwise subject. Bind `request_id`, `nonce`, exact `origin` and `purpose`, plus `iat`, `exp` and `jti`; include `auth_time` only when attested. |

### Poll transport

Use `POST` to the configured poll endpoint with the installation JWT in
`Authorization: Bearer` and no request body or query. Request `application/jwt`
and mark the request `Cache-Control: no-store`. The broker must also send
`Cache-Control: no-store` on every reply. The Workshop verifies TLS using Web
PKI, never follows a redirect, does not use an environment proxy, and does
not automatically replay a poll assertion. A new attempt signs a new assertion.

| Broker response | Workshop interpretation |
| --- | --- |
| `202 Accepted` | Still waiting. No evidence. |
| `200 OK`, `Content-Type: application/jwt` | One compact result of up to 4096 bytes. The response is not trusted until the signature, bindings and local proofs pass. |
| `403 Forbidden` | Broker refused the attempt. No evidence. |
| Anything else, bad content type, excess bytes, stalled body or connection failure | Transport failure. No evidence. |

The Host checks expiry at verification, not when the poll was sent. Poll
headers and body share one timeout of at most five seconds and never extend
the request deadline. Browser and tab proof digests stay on the Host. No poll
can issue a browser session. The in-memory operation can release verified
evidence once; cancelling locally before verification rejects even an already
retrieved result.

### Start, cancel and acknowledge transport

The Workshop uses the same pinned HTTPS origin for bodyless `POST` requests to
`/approvals/start`, `/approvals/cancel`, and `/approvals/acknowledge`. Each
operation has its own JWT type and exact endpoint audience. Start also signs
the Workshop origin, purpose, nonce and request deadline; acknowledgement
signs the exact result ID. A fresh assertion is required for each retry.
The broker atomically records assertion use and performs the requested
transition. It returns a review URL and comparison code on start, and an
empty `204` for a successful terminal action. Unauthorized, replayed and
mismatched requests receive an empty `403`. The Workshop accepts only a
bounded reply with a review URL on the pinned HTTPS origin and expected path.

### Broker durability

The `hosted_approval::broker` store has its own schema and refuses a Workshop
database. The SQLite implementation proves restart safety locally; it does not
choose the production database engine or configure a deployable service. A
caller must already have verified the registration and client proof, or the
provider and explicit hosted confirmation. The store rechecks ownership and
expiry after acquiring the writer transaction, then:

- Registers an exact request once. A retry cannot change the binding or
  deadline.
- Persists one signed result after confirmation. Polling with a fresh client
  assertion retrieves the same stored result until it expires or terminates.
- Records each valid client assertion's unique ID through its acceptance
  window, including authenticated requests that get no approval back.
- Serializes cancellation and acknowledgement. A matching fresh retry of the
  winning terminal action is harmless. Acknowledgement names the result;
  neither terminal outcome can yield the signed reply again.

### Broker HTTP and upstream verification

`hosted_approval::broker::http::BrokerHttp` mounts an Axum router on a dedicated
Identity HTTPS origin. `POST /approvals/poll` implements the wire contract
above. It verifies the Bearer assertion against the installed public keys and
configured endpoint, never against a key or endpoint from the request.

Authenticated request creation uses already-verified installation registration.
It returns a stable hosted address and comparison code for an identical retry.
The address opens a review page, not approval. Each provider
start creates a per-attempt browser cookie, state and PKCE S256 challenge.
Only the fixed Google or GitHub callback can claim its matching attempt.
Google uses the pinned issuer, key-set URL and RS256, and validates the client
audience and nonce. GitHub requests no scopes and uses the stable numeric ID
from its authenticated user endpoint. Neither connector supplies a provider
profile, email or upstream token to the Workshop. GitHub supplies no
authentication time.

Provider return saves a candidate, not a signed result. A separate same-origin
POST with the same hosted browser proof and the code from the Workshop tab
confirms the displayed origin and action. Provider issuer/subject mapping,
installation-specific subject and signing commit together. Pending ceremonies,
confirmed results and replay receipts survive broker restart. Expiry is checked
on use; a subsequent registration prunes expired requests and their ceremony
data. Completion or broker cancellation removes the ceremony data. Upstream
failure leaves the request unapproved; retry with a new provider attempt or use
local sign-in. The browser limit is per request, not a deployment rate limiter.

Run `cargo test --locked -p prism3d-identity hosted_approval` for the owning
suite. The router tests use the real Workshop poll client and disposable
loopback HTTPS listeners for the broker and fake Google/GitHub authorization,
token, key and user endpoints. They reopen the same broker SQLite file after
closing the listener and pool. These are two registered Workshop clients, not
two running Host services or a browser end-to-end suite. Test trust and fake
provider endpoints are compiled only in tests.

The router does not provision TLS, verify domain/key ownership, publish or
refresh broker keys, or manage a live installation registry. A deployment
must enforce the configured HTTPS authority and request bounds, keep the
broker pool private with SQLite foreign keys enabled, and omit authorization
headers, cookies and callback URLs from access logs. Before a public rollout,
provide registration and key rotation/revocation operations for the chosen
deployment, external rate limiting and scheduled idle retention cleanup.
The broker authenticates each cancel and acknowledgement separately from
polling. A retrieved result is not evidence that remote revocation was checked.

## Workshop completion for a returning member

`hosted_approval::workshop::ReturningApproval` records a local, expiring
intent before contacting Identity. Its digest binds the exact request,
issuer and origin, browser and tab proofs, and browser mode. Neither proof
is persisted or sent to the broker. The process retains the operation; a
Workshop restart abandons unfinished operations rather than restoring them.
Expired rows are pruned on later starts, and snapshots exclude the intent
and outcome rows.

Only an active profile already linked to the exact hosted issuer, registered
installation, and pairwise subject can sign in. Hosted links are separate
from configured provider links; name and email are never used. The Host
locks the profile then the exact link, refuses to silently switch a
different signed-in profile, and commits one session and one completed
outcome together. A conditional transition races cancellation against
completion. A unique result ID prevents a second issue; a failed write
leaves a valid pending operation retriable. Returned cookie attributes
follow the explicit browser mode, and no hosted result establishes fresh
local proof. On admission, the current link, active registration and
current local grants must still match.

The [operator runbook](hosted-sign-in-operator.md) covers explicit, verified peer
configuration. No deployment enables Identity by default. The Workshop hands
off to the configured broker's own HTTPS review page; a provider query hint
chooses which button to show there but conveys no authority. The sign-in card
keeps the tab proof in memory. A separate host-only cookie contains the
browser proof for that request. Neither proof is sent to the broker, encoded in
a destination, or saved in browser storage. Start, poll, cancel and final
passkey registration requests are same-origin JSON with an explicit action
header. Polling is paced per request; a stalled broker must not block cancel
or local passkeys. The Workshop returns its cookie only after the local
commit. It reports cancellation or acknowledgement outbound after the durable
local decision; an unavailable broker lets the result expire rather than
undoing a session or minting a new cookie.

Hosted setup and invitations follow the [session and enrollment contract](workshop-sessions.md):
the Workshop checks local authority again and commits the required passkey,
local profile, hosted link and session together. The direct callback's
browser-wide state and provider-only first setup are not used for hosted
sign-in. Linking an online account to an existing passkey-only profile is a
separate [local operation](https://github.com/prism3d-app/prism3d/issues/1440).

### Link an existing local account

The Workshop's `hosted_approval::linking::LinkApproval` records a distinct
`link` intent from a recently verified local passkey on a personal browser.
Its expiry cannot outlive the local direct-proof window or session. Identity
displays **Link online sign-in** and confirms that precise operation; it does
not receive the local profile, session ID or either browser proof. The
Workshop rechecks the same current browser session, passkey and grant before
attaching the verified subject. The new link and consumption receipt commit
together. A conflict never reveals who owns the other link, and linking
never creates a profile, changes permissions or issues a browser cookie.

In **Settings → General → Your sign-in**, a provider choice opens a
confirmation, not an approval request. The original tab keeps the random proof
in memory, opens a separate review link without an opener or referrer, and
polls no faster than the Workshop permits. Only a completed link refreshes
the account list as a success. Read the verified label from that list, never
from the selected provider. Report a conflict without naming the other owner.
The [isolated browser handoff](../../e2e/apps/settings/link-account.browser.ts)
uses a stand-in review page; the [Workshop HTTP tests](../../crates/identity/src/hosted_approval/broker/http/tests/workshop_flow/settings.rs)
exercise the real handlers with disposable providers.

### Disconnect an online sign-in method

In **Settings → General → Your sign-in → Linked accounts**, confirm **Disconnect**
on the selected link. If the current session does not prove a working local
passkey, sign in again with a passkey on a remembered browser before retrying.
If no passkey is available, use the existing local recovery instructions.

The Workshop's `hosted_approval::disconnect::disconnect` requires the
owner's fresh proof of their alternative local passkey in a remembered
browser. It works without broker configuration or network access. The
Workshop removes only the selected local link, ends the live browser
sessions that used it, and keeps the current browser, local passkeys and
grants. It does not disconnect the upstream account or affect other
Workshops.

The same transaction records a short-lived cutoff for the exact hosted
identity. The row holds its digest and cutoff time, not its profile. A
pending request can only be checked against that cutoff once Identity has
attested its subject. Sign-in, setup, joining and linking all reject proof
from an affected pre-disconnection operation, even if the account has
already been linked again. Because the wire clock uses whole seconds, a
request started in the same second as disconnection is also refused. The
cutoff is kept through the full approval window, pruned by a later
disconnect or grant change, and excluded from snapshots.

### Changes to workshop access

A returning approval does not identify its local profile until the broker
confirms the subject. Checking only the current role would let an older
approval finish after a promotion, or after suspension and restoration.
The Host therefore records the same cutoff for **each** linked identity
when it changes a grant, redeems a personal recovery code or removes a
profile. It does this even when hosted sign-in is currently disabled.

The transaction holds the profile, revokes codes issued by or for it,
then locks the linked identities in a stable order before recording one
cutoff time. Removal does this before deleting the links. Other grant
changes keep the links intact. A rollback preserves earlier approvals.
If sign-in commits first, the grant change invalidates that session; if
the change wins, the earlier approval cannot issue a session. A new
request after the cutoff uses the current grant.
