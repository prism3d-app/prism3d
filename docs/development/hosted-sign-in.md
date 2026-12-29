# Optional Prism3D Identity

Target for [#1449](https://github.com/prism3d-app/prism3d/issues/1449). Use a
Prism3D-operated sign-in service with **Google and GitHub**. A fixed hosted
callback and an authenticated outbound exchange avoid provider registrations
per workshop, public workshop listeners and redirects to arbitrary LAN URLs.
Do not proxy the workshop through Identity. Local passkeys and explicitly
configured OIDC/OAuth providers work without this service. Home Assistant
ingress does not participate.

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
   `sign-in`, `link` or `unlink`. Bind a fresh request ID and nonce to the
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
   request ID, nonce, origin, action, issued/expiry times, unique result ID
   and authentication time when verified. No browser relay of that assertion.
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
| Unlink | Confirm the exact link and consequences, require both proofs and test another usable method first. Protect the last Admin. Revoke dependent sessions and pending requests, not unrelated workshops. Lost provider: use independent local recovery and a fresh local passkey to disable that link without taking over the hosted account. |

Identity can correlate online login times, installations, network addresses
and linked provider accounts even with pairwise subjects. A compromised broker
could impersonate a linked identity. Limit access to those records; do not
collect provider profiles, email addresses or workshop activity. Discard upstream
tokens after identification. On disconnect, disable the affected link and
reject old pending approvals. Deliver revocations through authenticated outbound
sync and apply them locally on receipt. Offline hosts cannot promise immediate
remote invalidation. A provider outage stops new hosted approvals, not working
local sessions, local passkeys or local recovery. Never admit an unverified visitor.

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

Contract tests use two disposable registrations and stand-in Google/GitHub
evidence. They exercise signed outbound polls and results over loopback TLS,
redirect refusal, bounded replies, explicit confirmation, wrong-installation
denial, retries, local cancellation and two tabs. They do not exercise actual
upstream provider ceremonies.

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

The first store retains request tombstones and refuses expired requests; a
production broker still needs request retention/cleanup, registration and key
rotation, rate limits, and routes around these authenticated operations. It
does not check upstream registrations or user accounts itself. The Workshop
still must race its own cancellation against local consumption in the same
transaction as admission. A retrieved result is not evidence that remote
revocation was checked. Fixture trust must not become a deployment mode.

Before enabling a hosted sign-in route on the workshop, connect verified
registration to the [trusted connection](workshop-connectivity.md#first-contact)
and implement a single local completion transaction using the
[session and enrollment contract](workshop-sessions.md). Do not reuse the
direct callback's browser-wide state or its provider-only first setup.
Keep the first Admin's passkey and local setup/invitation authority in that
transaction; existing-profile link management is separate
([#1440](https://github.com/prism3d-app/prism3d/issues/1440)).
