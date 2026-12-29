# Reach a private workshop from a browser

Target for [#1447](https://github.com/prism3d-app/prism3d/issues/1447), not a deployed
service. The browser must authenticate the workshop **before** the workshop
authenticates the person. No companion app, public workshop listener, port
forwarding, certificate-warning exception or cloud account is required.

## First contact

Choose the connection mode in the **trusted deployment console**, not in an
HTTP page reached by IP. Show the exact origin (scheme, full hostname and any
non-default port) and a QR containing **only that address**. Keep the server
setup code separate. A valid certificate for a different workshop is not proof
that it is the workshop the operator intended.

| Mode | First contact and subsequent use |
| --- | --- |
| Managed HTTPS | The operator explicitly opts in once per installation. Automate naming, issuance, local termination and renewal after consent. Show the verified URL only when ready. No manual domain purchase, DNS editing or OAuth registration. |
| Operator HTTPS | Use the configured exact origin and a certificate already trusted by each browser. The operator owns DNS, ingress and renewal. This can operate on a never-connected LAN. No managed registration. |
| On-host only | Bind to loopback. Permit the configured `http://localhost:<port>` on that device only. Never advertise it to a phone as the server's address. Different ports do not isolate cookies or passkey RP IDs; do not share this host between installations. |

Without a configured mode, stay local and show the choices in the console.
On a private LAN address the optional HTTP listener serves only static directions:
“Open the secure workshop address shown by the person running Prism3D.”
No code entry, provider selection, QR, workshop identity, credential cookies,
scripts that initiate pairing, or automatic redirect. No LAN session traffic there.
Supply the trusted link to other people directly, e.g. in an invitation.

The Compose discovery listener and startup `workshop_origin` field provide
directions and the configured address. The operator's `workshop-address`
command shows the same origin and an address-only QR for off-host HTTPS.
Neither the field nor the QR is a TLS readiness result; the browser still
verifies the origin. Managed provisioning is not part of this entry path yet.

The browser must verify the certificate chain, time and exact host. Require
the configured origin on authentication requests; never construct it from a
caller-supplied Host, forwarding header or `next`. Reject a wrong authority at
the proxy. Accept forwarded transport metadata only from the configured private
ingress. Serve the entire app, media and streams under the same origin. Use the
full workshop hostname, not its parent domain, as the WebAuthn RP ID. Offer
passkeys only where the browser and server support them.

## Managed HTTPS

**Decision: opt in, then automate.** Leaving it disabled by default avoids publishing an
installation name or a private address without consent. Show these disclosures
before the first outbound request, independently of hosted sign-in:

- The naming service sees an opaque installation registration, source address,
  selected private address and update times. DNS answers can disclose the
  private address. Public certificate logs reveal the name. Never encode a
  person, workshop label, LAN address or secret in the name.
- The domain operator controls name resolution and validation and is therefore
  trusted for this origin. No workshop proxying, session keys, local content,
  roster, setup codes or analytics are needed. Do not use this domain for the
  hosted login service or unrelated applications.

1. The local deployment generates and protects a DNS registration key and a
   separate TLS key. Register only the public DNS registration key with proof of
   possession over authenticated outbound HTTPS. Allocate a unique opaque
   hostname in a dedicated tenant namespace; never reassign it. Isolate sites
   at the registrable-domain boundary (for shared hosting, establish the
   [public suffix boundary](https://publicsuffix.org/learn/) before launch).
   No shared wildcard private key, parent-domain cookies or shared RP ID.
2. The operator selects or confirms the private interface. Bind address updates
   to this DNS registration key, authorized name and fresh request. Permit only
   the intended LAN address, not arbitrary aliases, public destinations or
   loopback. Do not infer a private address from the observed external IP.
   Bind the local proxy to the intended network, not a public interface.
3. The local certificate manager owns its ACME account and requests only
   that host's certificate. The naming service accepts scoped DNS-01 challenge
   updates for that name only. Keep DNS zone credentials off the workshop server. Clean up
   challenge records. Verify the returned certificate and key locally before
   atomically activating them. Never install a custom root in the browser.
4. The local manager schedules renewal using the CA renewal window, otherwise
   after two thirds of the certificate lifetime. Add jitter, respect `Retry-After`
   and use bounded backoff. Persist orders across restarts. Enforce registration
   and issuance quotas per installation and across the parent domain. Do not
   rotate names or retry at boot to evade a limit. Check the CA's actual
   [issuance limits](https://letsencrypt.org/docs/rate-limits/) and arrange
   capacity before offering managed provisioning.
5. Keep serving the previous valid certificate during a failed renewal.
   Report the failing stage, last valid date and retry or operator action in the
   console. At expiry stop authenticated service there. Opting out stops updates
   and renewal, retires the record and registration and prevents reuse. Require
   an independently verified replacement path before switching. Public logs
   cannot be recalled.

## Failure and recovery

| Event | Required result |
| --- | --- |
| Fresh offline installation | Offer operator-managed trust or on-host access. A phone with only a bare IP and no pre-existing trust cannot securely bootstrap a remote server. Do not collect the setup code. |
| DNS-01 unavailable, quota exhausted or untrusted clock | Stay pending. Show the operator the cause, next retry and alternative modes; do not offer an unverified address. |
| Private DNS answers filtered or name unavailable | Check local resolution at the console and from the client network. Offer a trusted local resolver or operator HTTPS. Do not disable rebinding protection globally. Browser TLS errors can occur before app code runs. |
| DHCP change | Update the verified address binding, not the origin. Until resolution converges, certificate and name checks still apply. Do not change the RP ID or sign users in by IP. |
| Internet or hosted identity outage | Local sign-in and recovery work only if local resolution, time, certificate and local credential are usable. A cached DNS answer is not an offline guarantee. Never substitute an online identity for local access. |
| Restore or domain change | Retire the old instance before rebinding the DNS registration key. Require proof from protected backup or treat the replacement as a new registration. Reject simultaneous claims. A changed RP domain requires new passkeys; establish a recovery path before changing. Invalidate old sessions and pending requests on restore. Never reopen first setup. |

## Acceptance evidence

The local [`WorkshopCertificate`](../../host/service/src/managed_certificate.rs)
slot is the boundary between issuance and activation. It accepts only a trusted
chain for the registered name with the matching local private key. A refused
renewal keeps the prior certificate; a now-invalid certificate cannot be
selected. The disposable issuer tests exercise this boundary, including a real
in-memory TLS handshake. The local
[`ManagedHttps`](../../host/service/src/managed_certificate/issuance.rs) issuance
flow starts disabled. After opt-in with a registered name, it generates the TLS
key locally and sends only a signed certificate request for that name to its
issuer adapter. The fixture verifies the request, signs it and exercises
activation, issuer failure, timeouts and expiry.

On Unix the manager stores opt-in, the hostname, the TLS key and the validated
chain in one owner-only enrollment file under a trusted installation directory.
Keep this directory off shared storage and out of workshop snapshots. One
manager holds the directory lock. It validates and writes a replacement before
activating it; a process interrupted before the atomic rename leaves the last
committed record in place. On restart it validates the saved chain again without
contacting an issuer. An expired chain cannot be served, but enrollment is
retained so renewal can recover it with the same key. Opt-out removes the local
record; retiring a registration and switching to a replacement access path are
separate operations.

This path does not register DNS names, run ACME or switch a release's listener.

The [#1415 trial](https://github.com/prism3d-app/prism3d/issues/1415#issuecomment-8150540622)
verified origin restrictions in Chromium and separate TLS/name failures with
fixtures, not provisioning. [DNS-01](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge)
proves control of a public name without publishing the service.

For [#1430](https://github.com/prism3d-app/prism3d/issues/1430), use disposable
resolver, ACME and clock fixtures in proxy and packaging tests. Assert no outbound
contact before opt-in, no public exposure, wrong-key and wrong-name denial, quota
handling, renewal across restart and every failure row above. Bundled and standalone
browser suites must cover desktop and phone layouts, login through the verified
origin and no secrets in discovery. Check actual mobile browser trust separately;
emulation alone is not that evidence. No public issuance in tests.

No further UX choice is needed for this contract. The production namespace,
CA capacity and operational owner are launch prerequisites, not provisioned here.
