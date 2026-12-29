# Configure a disposable hosted sign-in pair

Hosted sign-in is off by default. It uses **two different hostnames**: the
Workshop's existing browser HTTPS origin (`PRISM3D_PUBLIC_URL`), and the
dedicated Identity broker's HTTPS origin for its browser routes and machine
requests. Different ports on the same hostname do not isolate cookies. Nothing
here provisions an origin, asks a Workshop to expose a public listener, or
changes local passkeys or [direct providers](../../deploy/alpha/sign-in-providers.md).

## Verify registration before configuring either side

1. Generate separate P-256 signing key pairs at the Workshop and broker, neither
   reused from TLS, DNS registration, session or settings credentials. Use
   unencrypted PKCS#8 PEM for private keys in protected secret mounts and
   SubjectPublicKeyInfo PEM for the public keys. For a disposable pair, use
   `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256` in a
   private directory with a restrictive umask and `openssl pkey -pubout`
   to export each public key.
2. Independently verify control of the exact Workshop HTTPS origin and
   possession of its installation signing key. Obtain the non-nil installation
   UUID, exact origin, registered key ID and public key from that verified
   process. Do not accept a request header, an asserted hostname or a key
   supplied in a request as registration. The examples below **do not** perform
   any of these checks or provide a signup endpoint.
3. Obtain and verify the broker's origin and result public keys, including
   their key IDs, through a separate trusted operator channel. Neither a
   request nor a signed token can select a broker origin or discovery URL.
   Transfer **only** the Workshop UUID, origin, key
   ID and public key to the broker, and only the broker origin, key IDs and
   public keys to the Workshop. Never copy the Workshop private key to the
   broker or the broker private key or OAuth credentials to the Workshop.

## Workshop configuration

Point `PRISM3D_HOSTED_APPROVALS_FILE` at a read-only TOML registration file in
the **Workshop process's** environment. Use canonical HTTPS origins without a
trailing slash, path, query, fragment or credentials; specify a port only when
it differs from 443. `workshop_origin` must exactly match the effective
`PRISM3D_PUBLIC_URL`, including a non-default port. The broker issuer and poll
URL are fixed by `broker_origin`; no network discovery happens at startup.

```toml
# /etc/prism3d/hosted-approvals.toml
installation_id = "9bc16bb9-cc7c-424b-95d5-f94241a441cf"
workshop_origin = "https://workshop.example:8443"
broker_origin = "https://identity.example"

[installation_signing_key]
key_id = "workshop-1"
private_key_file = "/run/secrets/workshop-approval-key.pem"

[broker_public_keys]
result-1 = "identity-result-public.pem"
```

The example names are placeholders. References inside either TOML file are
absolute paths or paths relative to the directory containing that file. Mount
all of them and make them readable only where intended. An explicitly set
variable with an empty path, or a missing, malformed or mismatched file, stops
Workshop startup. To disable hosted sign-in, **unset** the variable and
restart; do not point at an empty file. Standalone Filament does not opt in.

Stock Compose and Helm manifests do **not** supply this environment variable or
these mounts. A Compose override needs `environment` and read-only file mounts
on `services.prism3d`; setting the variable in the project `.env` alone is
insufficient. With Helm, customize the Workshop container's environment and
mounts (for example, with a post-renderer and separate Secret/ConfigMap).
Use a build containing this configuration support. No manifests or default
release settings are changed by this runner.

## Broker configuration and entry point

Supply a **different** file to the broker process. This file contains the
static, independently verified Workshop registrations, the broker's own
result signer, a private SQLite path and separate hosted-web Google and GitHub
client registrations. Configure those clients with their fixed HTTPS return
URLs at `<broker_origin>/approvals/callback/google` and
`<broker_origin>/approvals/callback/github`. These are not Workshop callbacks.
Startup checks local input only; it does not validate OAuth credentials with
providers or contact the Workshop.

```toml
# /etc/prism3d-identity/approval-broker.toml
bind = "127.0.0.1:8181"
broker_origin = "https://identity.example"
sqlite_path = "/var/lib/prism3d-identity/approvals.sqlite3"

[result_signing_key]
key_id = "result-1"
private_key_file = "/run/secrets/identity-result-key.pem"

[providers.google]
client_id = "replace-with-hosted-google-client-id"
client_secret_file = "/run/secrets/identity-google-client-secret"

[providers.github]
client_id = "replace-with-hosted-github-client-id"
client_secret_file = "/run/secrets/identity-github-client-secret"

[[verified_workshops]]
installation_id = "9bc16bb9-cc7c-424b-95d5-f94241a441cf"
workshop_origin = "https://workshop.example:8443"

[verified_workshops.public_keys]
workshop-1 = "workshop-approval-public.pem"
```

Create the SQLite file's parent directory before running, with access limited to
the broker operator. The runner creates the database file if needed, migrates the
broker schema and refuses another owner's database. On Unix the file may not
grant permissions to group or other users. Allow only the broker to access the
file, its journals and backups.

```sh
PRISM3D_APPROVAL_BROKER_FILE=/etc/prism3d-identity/approval-broker.toml \
  cargo run --locked -p prism3d-identity --example approval-broker
```

The example listens on plain HTTP **loopback only**. A trusted reverse proxy on
the same machine must terminate HTTPS, enforce the single configured broker
authority, and send both browser and machine routes under `/approvals/` to that
listener without rewriting paths or redirecting machine requests. Browsers and
the Workshop use the configured HTTPS origin, never the loopback address. Keep
the listener inaccessible to untrusted processes. Do not log authorization
headers, cookies, callback query strings or approval payloads. Use synchronized
clocks. The provider routes use the real Google and GitHub endpoints; the command
does not supply test provider accounts, TLS, operational monitoring, rate limits,
automatic registration or a production deployment.

The runner serves the `BrokerHttp` routes compiled into the build. A listener
alone does not enable sign-in: a complete flow also needs the Workshop browser
routes and authenticated machine exchange.

## Rotation, revocation and disabling

- **Workshop keys:** independently verify possession of the current and
  replacement keys before updating the verified broker registration. Add the
  replacement public key under a new ID, restart the broker, then update and
  restart the Workshop with the new private key. Allow the old key only for the
  already-in-flight window, then remove it and restart the broker again.
- **Broker keys:** distribute and independently verify a replacement public key
  under a new ID. Pin both public keys at Workshops before restarting the broker
  with the new signer. Remove the old pin after outstanding results expire.
  Unknown key IDs are refused; there is no automatic refresh or revocation feed.
- **Compromise or origin change:** stop accepting hosted sign-in for the affected
  deployment immediately. Remove the compromised key or registration from the
  relevant trust files and restart; do not wait for routine overlap. Disable
  hosted sign-in at the affected Workshop and handle existing sessions locally.
  Do not re-enable while old pending work can still be used. A Workshop origin
  change or lost key requires independent origin and registration verification;
  without continuity, obtain a new registration and relink with fresh local
  proof. Configuration is read at startup; changing a file does not itself
  revoke anything on a running process or offline Workshop.

Keep local access available before opting in or rotating. For the trust model and
protocol, see [Optional Prism3D Identity](hosted-sign-in.md). To verify locally
without live credentials, run `cargo test --locked -p prism3d-identity --lib
hosted_approval` and `cargo test --locked -p prism3d-host --lib config::tests`.
