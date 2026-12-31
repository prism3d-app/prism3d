# Reach a private workshop from a browser

The browser authenticates the Workshop before the Workshop authenticates the
person. The operator owns the hostname, DNS and TLS proxy. Prism3D does not run
a naming service or issue certificates. See [#1430](https://github.com/prism3d-app/prism3d/issues/1430)
and the decision on the [proposed naming service](https://github.com/prism3d-app/prism3d-architecture/issues/21).

## First contact

Choose the connection mode using the trusted deployment console:

| Mode | First contact and subsequent use |
| --- | --- |
| Operator HTTPS | Use the exact configured origin and a certificate already trusted by the browser. The operator owns DNS, ingress and renewal. Caddy is the [reference proxy](../../deploy/alpha/deployment.md#use-an-operator-provided-https-certificate-with-compose); another proxy can do the same job. |
| Private CA | For an offline network the operator can run Caddy with its local CA. Each client explicitly trusts only the public CA certificate from a trusted source. Never click through certificate warnings or distribute the CA's private key. |
| On-host only | Bind to loopback and use the configured `http://localhost:<port>` on that device only. Ports do not isolate cookies or passkey relying party IDs. |

The `workshop-address` command shows the configured origin and an address-only
QR for off-host HTTPS. Startup logs show the origin separately from the setup
code. Neither the log nor the QR proves TLS readiness. Compare the exact
address through a trusted channel and require normal browser certificate
validation before entering a code.

The optional [bare-IP HTTP discovery listener](../../deploy/alpha/deployment.md#optional-lan-address-directions)
serves static directions only. It exposes no setup code, sign-in, session,
Workshop data or auto-redirect. Keep the bundled proxy's upstream port on
loopback and do not forward a public port to the Workshop.

Authentication uses the configured origin, never an origin derived from a
caller-controlled Host, forwarding header or `next`. Forward the entire site at
one origin, preserve the host name, and use the complete hostname rather than
the parent domain as the WebAuthn relying party ID.

## Failure and recovery

| Event | Result |
| --- | --- |
| Fresh offline installation | Use explicitly trusted private HTTPS or on-host access. A bare LAN IP with no prior trust is not a secure route for entering a setup code. |
| DNS-01 or renewal failure | Keep serving the last valid certificate while the operator's client retries. When it expires, repair issuance rather than falling back to HTTP. DNS credentials stay with the operator's ACME client or proxy. |
| Private DNS answers filtered or name unavailable | Check the hostname resolves to the private proxy from the client. Use a trusted local resolver or a narrow exception for the exact hostname if the network supports it. Do not disable DNS rebinding protection globally. |
| Private address changes | Update local DNS and the proxy bind address. Keep the hostname and WebAuthn relying party ID unchanged. |
| Internet or Hosted Identity outage | Local sign-in and recovery still need correct local resolution, time, a trusted certificate and local credentials. A cached DNS answer is not an offline guarantee. |
| Hostname changes | Passkeys do not follow the new hostname. Plan a recovery path first and use the existing installation rather than reopening initial setup. |

## Acceptance evidence

The [operator HTTPS suites](ci.md#temporary-local-only-e2e) exercise real bundled
Workshop and standalone Filament through the reference proxy. They privately
resolve a fixture hostname to loopback, load an already-provisioned certificate,
reject an untrusted certificate and a different origin, and reach the Host's
first-Admin passkey options at the configured HTTPS origin. The operator can
use [DNS-01](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge) to
obtain such a certificate without exposing the Workshop.

The earlier [`WorkshopCertificate`](../../host/service/src/managed_certificate.rs)
and [`ManagedHttps`](../../host/service/src/managed_certificate/issuance.rs)
tests exercise local validation, a disposable issuer, a TLS handshake, renewal
failure and restart persistence. They do not enable automated provisioning in
a release. The Caddy path does not use that certificate manager or add a second
one to an operator's deployment.

Alpha sign-in and browser pairing are verified in separate browser contexts on
the same machine. Neither these checks nor the HTTPS fixtures establish
physical-device or LAN compatibility, and none contacts a live DNS or ACME
provider.
