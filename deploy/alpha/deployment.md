# Install Prism3D or Filament by Prism3D (alpha)

Pick **one product per installation**. The workshop runs Filament inside
`prism3d`; standalone has its own `filament` image. This guide builds from a
checkout. For a tagged prerelease, use the
[public alpha packages](README.md) instead of building locally. Home Assistant App packaging is
separate from using Home Assistant sensors.

| Product | Compose | Helm | Sign-in owner |
|---|---|---|---|
| Prism3D workshop | `compose.yaml` | `deploy/charts/prism3d` | `prism3d` |
| Filament by Prism3D | `compose.filament.yaml` | `deploy/charts/filament` | `filament` |

Start with a **fresh install** unless you are following a supported upgrade.
Never layer the product files or share databases across owners or installations.
Use separate domains, keys, providers and backups. Standalone runs Filament
with its own Host and inventory databases. It does not need Machines, Projects,
a bucket or search. Filament uses the same schema in each package; that does
not make switching product modes an installation migration.

## Optional LAN address directions

The workshop stays on its normal loopback port or its separately configured,
browser-trusted HTTPS origin. To show plain directions when someone opens the
server's bare IP, run the discovery listener **as its own Compose project**, not as
an override or a reverse proxy for the workshop. Set `PRISM3D_DISCOVERY_BIND` to
the server's private LAN IP, never to a wildcard or public address:

```sh
PRISM3D_DISCOVERY_BIND=192.168.1.50 docker compose -f deploy/compose/discovery.yaml up -d --wait
```

Replace `192.168.1.50` with the address on your LAN. The listener uses port 80
by default; set `PRISM3D_DISCOVERY_PORT` if another service already uses it.
Do not forward that port from the internet. The page does not redirect, take a
setup code, or serve anything from the workshop. Tell people the exact HTTPS
address separately and enter the setup code only there or in the on-host
localhost browser. Discovery does not provision a hostname or certificate.

The workshop and standalone Filament report `workshop_origin` in their
startup logs, separately from the setup code. Use an address marked
`on_host_only=true` only in a browser on that server. For an HTTPS address,
compare the browser's origin with the log and require normal browser
certificate validation before entering a code. The log reports configuration,
not whether the HTTPS proxy or its certificate is ready.

## Use an operator-provided HTTPS certificate with Compose

The [reference Caddyfile](operator-https.Caddyfile) is for a separate Caddy
running on the same machine as the product's Compose proxy. It serves only
HTTPS and loads the operator's certificate files without issuing its own.
An existing reverse proxy can do the same job; do not run a second TLS proxy
in front of it just for Prism3D.

| Setting for the TLS proxy | Value |
|---|---|
| `WORKSHOP_HTTPS_HOST` | Your stable hostname, with `:port` only if using a nonstandard HTTPS port |
| `WORKSHOP_HTTPS_BIND` | The proxy's private interface address; the example defaults to loopback |
| `WORKSHOP_TLS_CERT` | The PEM file with the certificate followed by any intermediates |
| `WORKSHOP_TLS_KEY` | The matching PEM private key, readable only by your proxy and certificate tooling |
| `WORKSHOP_HTTP_UPSTREAM` | `127.0.0.1:8080` for bundled Workshop or `127.0.0.1:18080` for standalone Filament, unless you changed the Compose port |

Point local DNS at the private proxy address. Set `PRISM3D_PUBLIC_URL` for the
Workshop or `FILAMENT_STANDALONE_PUBLIC_URL` for standalone Filament to the
exact `https://` origin people open, including the port if nonstandard. Leave
the Compose proxy on loopback. Do not publish the upstream, forward a public
port, or authenticate on bare-LAN HTTP. Without an HTTPS proxy, leave the
default `localhost` configuration in place.

Your existing ACME client or proxy can issue and renew using DNS-01. It
contacts your DNS provider and certificate authority; those services do not
need inbound access to the Workshop. DNS credentials belong with that client
or proxy, not in the Workshop environment. With certificate files, configure
your renewal job to validate the replacement and reload Caddy after renewal.
If renewal fails, keep serving the last valid certificate and alert before it
expires. After expiry, fix issuance instead of falling back to HTTP or
bypassing the browser warning. If the private address changes, update local
DNS and the proxy's bind address, not the sign-in hostname.

After configuration, check that a trusted client can reach `/login` **at that
exact origin** and that the certificate is valid there. Successful startup or
configuration validation alone does not establish readiness.

## Server slicing requirements

The Projects service runs the optional Slicer job queue. These packages do
**not** include a command-line slicer. After sign-in `GET /api/slicer`
reports `empty` when there are no verified tools. An unavailable database,
worker or temporary area reports `unavailable` with a reason. Neither case
prevents Library startup. Disable server jobs with `PRISM3D_SLICER=disabled`
in Compose or `projects.slicer=false` in Helm. This does not disable
personal browser engine preferences. Keep the same Slicer database selected
when turning server jobs on or off.

On Linux, Projects discovers OrcaSlicer only at `/opt/prism3d/orca` with
`/usr/local/bin/slicer-launch`. It verifies the exact native runtime and
[reviewed Snapmaker U1 profiles](../../docs/development/orca-u1-qualification.md)
before offering it. Discovery is on by default and does not install a tool.
To skip Orca even if a matching installation is present, set
`PRISM3D_SLICER_ORCA=disabled` in Compose or `projects.slicerOrca=false` in
Helm, then restart Projects. A refused installation is reported in the
Projects log and does not stop Library.

In full Prism3D, Machines checks connected printer selections over
`targets.sock` in `PRISM3D_SLICE_TARGET_DIR` (`/run/slice-targets`).
Keep this private directory at mode `0700`, writable only by `prism3d`,
mounted read-only in `projects` and absent from the proxy. This is separate
from the opposite-direction staging mount and works without Print queue.
If verification fails, check both mounts and the Workshop log, then retry.
The listener retries a failed bind every five seconds. After removing a
running socket, restart `prism3d` to recreate it. Standalone Workspace
omits the mount and setting. Model-only requests need neither.

The following requirements apply only to server slicing, not Library,
the rest of Workspace or browser slicing.

- Linux 6.2 or newer with Landlock ABI 3 or later enabled, seccomp filtering
  and readable cgroup v2 memory accounting in a private cgroup namespace.
  Missing accounting disables server slicing, not Library. Runtime checks decide availability, not
  the distribution name. Do not grant privileged mode or mount a Docker socket.
- A dedicated memory-backed mount at `/run/slicer` in Projects. Compose's
  `SLICER_SCRATCH_MIB` and Helm's `projects.slicerScratchMiB` set both the
  mount size and job budget, in MiB (256–4096, default 1024). On Kubernetes,
  the node must actually enforce the Memory `emptyDir` size limit. A disk
  directory with no hard quota is not a substitute.
- A local volume with block preallocation for private temporary files in
  `/var/lib/project-storage/slices` (mode `0700`, same device as Library).
  Omit this directory from backups. Keep the Slicer database and its
  preferences; restored plates with missing temporary files need a new slice.
- If you add a reverse proxy or Ingress, stream requests and responses
  without buffering. Allow at least 1 GiB plus multipart framing and
  metadata (for example, 1100 MiB), over 60 seconds of inactivity and an
  hour of transfer time. The supplied Caddy routes impose no smaller limit.
- The Projects memory **limit**, including scratch, defaults to 6 GiB
  (`PROJECT_MEMORY_LIMIT` in Compose or `projects.memoryLimit` in Helm).
  It is not a reservation. With the default scratch size, starting a plate
  needs at least 2816 MiB free on both the server and inside the Projects
  limit: 1024 for scratch, 1024 for Workspace headroom and 768 for the
  process. At 256 MiB scratch the minimum is 2048 MiB free. Add the memory
  already used by other services and the OS when sizing the server.
  Larger plates can need substantially more. If there is not enough room,
  only the slice is refused. The child has its own limits, but unrelated
  memory pressure can still stop Workspace in the shared container.

Home Assistant app server slicing remains unavailable until its isolation
and background access have been tested.

## Start a local sandbox

Run from the repository root with Docker Compose 2.24.4 or later. Use
private shells. For a workshop:

```sh
export PRISM3D_SESSION_KEY="$(openssl rand -base64 32)"
docker compose -p workshop -f compose.yaml up --build -d --wait
docker compose -p workshop -f compose.yaml logs prism3d | grep 'Setup code'
```

Open `http://localhost:8080/login`. For a separate inventory use the
[standalone quick start](filament-standalone.md#disposable-compose-sandbox)
on `http://localhost:18080`. Use separate browser profiles on localhost;
ports do not separate cookies. The development workshop can generate an
ephemeral session key if omitted. Standalone always requires its own
`FILAMENT_STANDALONE_SESSION_KEY`. Preserve these base64 keys (at least
32 random bytes) across restarts. Keep credentials out of Git, terminal
history, shared logs and expanded `docker compose config` output.

## Database selection

Fresh Compose and Helm installations use SQLite. Each installed owner has a
separate file. The four databases in the Workshop process are under
`/var/lib/prism3d/database` (`prism3d_database` in Compose). Standalone Filament
keeps its two under `/var/lib/filament/database` (`filament_database`).
The Projects process keeps `projects.sqlite3`, the Storage registry
`catalog.sqlite3` and Slicer's `slicer.sqlite3` in `/var/lib/project-storage`,
alongside the local Library directory. Settings keys, media and enrolled
destinations keep their existing paths.

Keep SQLite files and their journal sidecars on **local persistent disk**, not
NFS, SMB or a network share. Do not share a file between owners or overlap
replacement instances. With no PostgreSQL URL, the selected owner uses its local
file. An explicitly empty, malformed or unusable PostgreSQL URL fails rather
than opening a local database. Keep the same selection on restart; changing the
engine does not copy records or adopt an existing Library.

| Installed owner | SQLite file | PostgreSQL setting in the owning process | Disposable PostgreSQL service / volume / database |
|---|---|---|---|
| Workshop Host | `host.sqlite3` | `DATABASE_URL` | `postgres` / `postgres_data` / `prism3d` |
| Machines (Printers) | `machines.sqlite3` | `PRISM3D_MACHINES_DATABASE_URL` | `machines-postgres` / `machines_data` / `machines` |
| Workshop Filament | `filament.sqlite3` | `PRISM3D_FILAMENT_DATABASE_URL` | `filament-postgres` / `filament_data` / `filament` |
| Projects | `projects.sqlite3` | `DATABASE_URL` on `projects` only | `projects-postgres` / `projects_data` / `projects` |
| Managed Storage | `catalog.sqlite3` | `PRISM3D_STORAGE_DATABASE_URL` on `projects` only | `storage-postgres` / `storage_data` / `storage` |
| Slicer preferences and optional jobs | `slicer.sqlite3` | `PRISM3D_SLICER_DATABASE_URL` on `projects` only | `slicer-postgres` / `slicer_data` / `slicer` |
| Production (workflow only) | `production.sqlite3` | `PRISM3D_PRODUCTION_DATABASE_URL` | `production-postgres` / `production_data` / `production` |
| Standalone Host | `host.sqlite3` | `DATABASE_URL` on `filament` only | `host-postgres` / `host_data` / `prism3d` |
| Standalone Filament | `filament.sqlite3` | `PRISM3D_FILAMENT_DATABASE_URL` | `postgres` / `postgres_data` / `filament` |

Slicer follows Storage's opt-in pattern: supply `PRISM3D_SLICER_DATABASE_URL`
in the external Compose environment or set `database.slicer=postgres` and
add that key to Helm's existing Secret. Use a distinct database. The local
PostgreSQL overlay creates it automatically. Projects does not wait for it.

### PostgreSQL opt-in with Compose

For disposable local PostgreSQL, add
[`deploy/compose/postgres.yaml`](../../deploy/compose/postgres.yaml) to the
Workshop package or
[`deploy/compose/filament.postgres.yaml`](../../deploy/compose/filament.postgres.yaml)
to standalone. These start the databases listed above on separate private
networks. Do not publish database ports or attach unrelated containers.

For operator-managed Postgres 17, provision a migration-capable role and a
dedicated database for each owner you opt in. Use the external overlays to
switch multiple owners at once:

| Additional file (after the product file) | Required variables |
|---|---|
| `deploy/compose/external-db.yaml` | `PRISM3D_SESSION_KEY`, `PRISM3D_DATABASE_URL` (Host), `PRISM3D_MACHINES_DATABASE_URL`, `PRISM3D_FILAMENT_DATABASE_URL`; `PRISM3D_PROJECTS_DATABASE_URL` when Projects is installed; `PRISM3D_PRODUCTION_DATABASE_URL` and `PRISM3D_HOST_GRANT_HISTORY` when the workflow is enabled; optional `PRISM3D_STORAGE_DATABASE_URL` to switch the Storage registry as well |
| `deploy/compose/filament.external-db.yaml` | `FILAMENT_STANDALONE_HOST_DATABASE_URL` (Host), `PRISM3D_FILAMENT_DATABASE_URL` |

For a mixed installation, start with the SQLite base and use an override to
add only the selected owner's URL. For example, to store just the managed Storage
registry in PostgreSQL:

```yaml
services:
  projects:
    environment:
      PRISM3D_STORAGE_DATABASE_URL: ${PRISM3D_STORAGE_DATABASE_URL:?Set the dedicated Storage database URL}
```

Likewise, for a Workshop Host, Machines, Filament or Production opt-in set the
same environment variable on both `workshop-schema` and `prism3d`. Only the
Projects process receives the Projects and Storage URLs. Supply URLs from a secret
manager, percent-encoding credentials. The Host grant history is a non-secret,
installation-specific UUID. Keep it across ordinary restarts; use a new
UUID after a divergent Host restore. The default Compose UUID is for the
disposable sandbox. Keep the same `-p` and ordered
`-f` arguments for every operation, including logs and backups. Always list the
product file first: Compose resolves every file's relative paths from its folder. Add profile overlays **after**
the database choice and local custom mounts last. See
[recovery](#upgrade-and-restore) before changing an existing installation.

## Ingress and identity

Only Caddy publishes a loopback port. On Kubernetes route the entire `/`
path of one HTTPS host through the cluster's TLS ingress to port 80 of the
chart's ClusterIP Service. Preserve the Host, cookies, redirects, uploads,
WebSockets and streaming responses. Do not route to private application
ports or expose Postgres. Limit ingress to trusted proxies; configure
trusted proxy addresses and the Spoolman allowlist separately.

Inside the workshop, Caddy sends Filament routes to Prism3D's private Unix
socket at `/run/prism3d/ingress/workshop.sock`. Host handles human sessions
in the same process. Prism3D accepts Caddy's client-address headers only
on that socket, not over TCP. Do not mount the ingress directory in other
containers or expose another way to reach the socket. Projects still uses
Caddy's forward-auth check and its own upstream. In Compose, keep the
Projects listener reachable only inside the trusted Workshop deployment.
Do not publish its port, attach untrusted containers to a network that
reaches it, or let untrusted host workloads reach that network. The listener
trusts the profile from Caddy's sign-in check and does not authenticate
sessions itself. This boundary also protects personal Library notes.

Before creating accounts or labels, choose the final
[HTTPS origin](https://prism3d.app/docs/help/https-address/), without a path. Set `PRISM3D_PUBLIC_URL`
for the workshop, `FILAMENT_STANDALONE_PUBLIC_URL` for standalone Compose
or `publicUrl` for either chart. This controls callback and QR destinations,
not TLS installation. Changing domains can invalidate passkeys and labels.

Sign-in is mandatory from first start, including for monitoring and installed Help.
Use the newest private setup code to [make the first Admin](https://prism3d.app/docs/help/first-sign-in/).
Admins invite Users and manage printer grants. Verify in a signed-out browser
that a workshop bookmark leads to sign-in before you see any workshop data.
Passkeys need no provider.
For [optional providers](sign-in-providers.md), mount `providers.toml` and
its referenced secret files on the sign-in owner only. In Compose set
`PRISM3D_PROVIDERS_FILE` or `FILAMENT_STANDALONE_PROVIDERS_FILE` to the
in-container path. In Helm set `providersSecret` to a Secret containing
the files, mounted at `/run/prism3d/providers` or `/run/filament/providers`.
Register `<publicUrl>/login/callback`. Do not expose setup codes in tickets.

Browser sessions and integrations are separate. Only an Admin can register a
[Filament API client](https://prism3d.app/docs/filament/api-clients/), allow a
Spoolman address or issue a single-printer OBS link. None signs a person in.
New installations start with no such grants.

An Admin can optionally connect Home Assistant in **Settings → General**.
[Sensor linking and drying](filament-standalone.md#optional-home-assistant-readings)
do not supply login, and inventory does not require Home Assistant.

## Install with Helm

Use only an authorized cluster. Build `prism3d` and, if used, `projects`
from the same revision, or only `filament` for standalone. The `prism3d`
and `filament` images both carry the Filament web assets and the pinned
catalog, which each binary validates during the build. Make the images
available to the nodes under immutable tags or digests. Replace the example
image names below. The workshop requires
Kubernetes 1.33+. The `workshop-schema` init container runs `prism3d migrate`
against the configured databases using the same Prism3D image as the server. It must
exit successfully before the regular containers start. Remove any old
`filamentImage` Helm value; the workshop chart no longer accepts it.
There is one StatefulSet
ordinal and one printer connection owner. Never scale it, force-delete a
pod on a partitioned node, or point two releases at the same workshop.
Standalone uses one Recreate Deployment. Only the proxy listens outside
pod loopback. Keep untrusted sidecars out of these pods.

In a dedicated namespace provision these Secrets outside Helm:

- `auth`: `PRISM3D_SESSION_KEY` for either product. The workshop needs
  `PRISM3D_HOST_GRANT_HISTORY` when the workflow is enabled. No URL keys
  are needed for SQLite. For an owner selected as PostgreSQL, add the key named
  in the table above; Projects is the exception, reading
  `PRISM3D_PROJECTS_DATABASE_URL` from the Secret. Never pass credentials in Helm values.
- `settings`: a file `key` with 64 random hexadecimal digits, unique to
  the installation. Required for the workshop. For standalone it is
  [optional for local models](filament-standalone.md#optional-settings-key-for-ai-providers).
- Optional `projects.storageS3Secret`: a separate Secret with `key` and
  `slots.json` for [deployment-approved S3 buckets](projects-library.md#connect-a-trusted-s3-compatible-bucket).
  The default local Library needs no extra Secret.

The charts request persistent `ReadWriteOnce` storage for SQLite. Set
`sqlite.storageClassName` to a class backed by local disk if the default class
is unsuitable. The application SQLite claims default to `sqlite.size=1Gi`
and are retained on Helm uninstall; do not use uninstall to restart the app.
Projects keeps its existing `project-storage` claim for private
files and the default Library, even when its databases use PostgreSQL. Its
default request is `projects.storageSize=10Gi`; select a local disk class with
`projects.storageClassName`. Do not mount SQLite on a shared filesystem.

```sh
helm install workshop deploy/charts/prism3d -n workshop --wait \
  --set image=prism3d:alpha,projects.image=projects:alpha \
  --set publicUrl=https://workshop.example.org,existingSecret=auth,settingsKeySecret=settings
```

For **standalone** with its own namespace and Secret:

```sh
helm install inventory deploy/charts/filament -n inventory --wait \
  --set image=filament:alpha,publicUrl=https://filament.example.org,existingSecret=auth
kubectl -n inventory logs deployment/filament-inventory -c filament | grep 'Setup code'
```

The Services in these examples are `prism3d-workshop` and
`filament-inventory`. Supply your own DNS, certificate, ingress and network
policy. No chart provisions an external bucket or a public endpoint.

To opt in per owner, set `database.host`, `database.machines`, `database.filament`,
`database.projects`, `database.storage` or `database.production` to `postgres`
and create its dedicated database and Secret entry. Standalone only accepts
`database.host` and `database.filament`. For example, `--set database.storage=postgres`
leaves the rest of the Workshop on SQLite. Use managed Postgres or install one
release of the optional **single-instance**, non-HA `deploy/charts/postgres`
chart per selected owner:

```sh
helm install registry deploy/charts/postgres -n workshop --wait \
  --set database=storage,existingSecret=storage-db,size=8Gi
```

Provide `POSTGRES_PASSWORD` and `APP_PASSWORD` in that database release's Secret.
For this example, set `PRISM3D_STORAGE_DATABASE_URL` in `auth` to
`postgres://storage:<encoded-app-password>@db-registry/storage`. Initialization
runs only on an empty claim; rotating the Secret alone does not rotate a password.

## Workshop profiles and health

| Choice | Compose overlay | Workshop Helm values |
|---|---|---|
| Without Projects or workflow | `deploy/compose/no-projects.yaml` | `projects.enabled=false,workflow=false` |
| [Managed timelapses](#managed-timelapses) without Projects | Add `deploy/compose/managed-clips.yaml` after `no-projects.yaml` | Also set `managedClips.enabled=true` |
| Keep Projects, omit the queue, its database and staging | `deploy/compose/no-workflow.yaml` | `workflow=false` |
| Without local search | `deploy/compose/no-searxng.yaml` | Already omitted |
| Allow deployment-approved S3 destinations | `deploy/compose/project-s3.yaml` | `projects.storageS3Secret` |
| Service health export | `deploy/compose/telemetry.yaml` plus `PRISM3D_OTLP_HOST` | `otlpHost` |

Both packages default to a persistent local Library with no object server.
Compose includes SearXNG; Helm does not ship a local search engine.
Projects generates its own encryption keys. `projects.connectorsSecret`
mounts optional [MyMiniFactory credentials and pre-upgrade keys](discover.md#connector-files) as read-only files. See
[Discover](discover.md) and [Library](projects-library.md). The reduced
profile removes Projects services, not the alpha shell's existing links;
an authenticated request for an omitted app returns 404. A service outage
is different. The [read-only queue](../../docs/development/production-queue.md) runs inside
`prism3d`, not in a Production process. There are no
independent slicer or CAD processes to enable today; see
[ADR 0010](../../docs/adr/0010-running-services.md#the-services).

In workshop Compose, `workshop-schema` opens the same private SQLite files as
the running Workshop; when using the disposable PostgreSQL overlay it waits
for the selected database services. The job runs the same owner
migrations as normal Prism3D startup, with no session key, HTTP listener or
printer connection. Prism3D waits for the job; Projects has its own startup
and does not wait for the job or share its database. Standalone Filament
runs the Host and Filament migrations before listening.
If it fails, inspect
`docker compose ... logs workshop-schema` or
`kubectl -n workshop logs prism3d-workshop-0 -c workshop-schema` privately.
If you override database settings in custom Compose files, give the migration
and application containers matching selections and mounts.

Probe `/health` for the workshop and `/api/filament/health` for Filament
(mounted or standalone). Private readiness probes check both paths on
the workshop's TCP listener. This health path does not grant trust to
client-address headers on TCP.
Compose still waits for healthy Prism3D before starting Caddy.
The workshop Service publishes its sole Caddy endpoint even when the pod
is unready. This keeps sign-in, Printers and mounted Filament available
if just Projects is down. An unavailable Prism3D process affects both
Printers and Filament. Use `/health`, not endpoint presence, to check the
proxy and host. A failed app probe still blocks `helm --wait`.

When selected, Compose checks Postgres with `pg_isready` over TCP. The Postgres chart
connects over TCP with `APP_PASSWORD` as the application role and checks
database ownership and permission to create in `public`. If first startup
was interrupted, preserve the claim, check the Secret and private logs,
and initialize a fresh claim under a new release name. Restore any data
before switching the application URL. Restarting with a nonempty data
directory does not rerun initialization. Probes do not check printer
connectivity or the contents of a backup.

Telemetry is off by default. Supply only `host[:port]` (for example
`collector.example.org:4318`); the collector sends status and duration of
synthetic proxy, printer service and Filament checks over HTTPS to
`/v1/metrics` every 30 seconds. It does not feed the UI. Use the standard
Compose proxy network, not the Tailscale network-mode overlay, with
telemetry. Neither the collector nor its destination is a sign-in service.

### Storage in releases without Projects

When Projects is installed it hosts the installation’s Storage registry, as
described under [Database selection](#database-selection). Do not point another
process at that registry or its roots.

Standalone Filament and a Workshop without Projects can host the registry
themselves. Keep `PRISM3D_STORAGE_DIR` on private persistent **local** disk.
Preserve `catalog.sqlite3` and the `local/` directory together, including
hidden marker files. The default directory beside a local owner database is
`prism3d-storage/`. If every owner uses PostgreSQL and the release has no
local volume, mount one and set the directory explicitly. Do not use an
ephemeral container directory. A release using managed clips shares the
[clip registry](#managed-timelapses), not a second catalog.

Optional settings for the process hosting Storage without Projects:

- `PRISM3D_STORAGE_ARCHIVE_DIR`: an existing, empty, dedicated directory
  outside the registry directory, offered as `archive`. For managed clips
  use `PRISM3D_CLIP_ARCHIVE_DIR` instead. Verify the mount before enrollment.
- `PRISM3D_STORAGE_S3_DIR`: a private mount with the same `key` and
  [approved bucket definitions](projects-library.md#connect-a-trusted-s3-compatible-bucket)
  as `PROJECT_STORAGE_S3_DIR` on Projects. Preserve the key outside the catalog.

Include all registered destinations and the catalog in stopped backups.
Changing the selected root or replacing a bucket is not a recovery procedure.

If the catalog cannot be locked, opened or migrated, or the trusted bucket
configuration cannot be loaded, **Settings → Storage** is unavailable. Standalone
Filament (including Supervisor ingress) and a Workshop without Projects or
managed clips can still serve unrelated requests. Fix the selected storage
directory or configuration and restart; the release won’t choose another
catalog.

Managed clips always require their registry at startup. If the configured S3
mount fails to load, local clips can still run with Storage Settings unavailable
only when the catalog confirms there are no pending or enrolled buckets.
Otherwise, restore the original S3 configuration and key before restarting.

### Managed timelapses

The Workshop without Projects can keep new recordings and edits in local
Storage instead of the Machines database. This is an opt-in for **one
installation without Projects**. Do not use it to change an existing Projects
installation to a different registry. With Projects installed, its separate
process already owns Storage, and the Workshop continues to store clips inline.

Keep the Compose `clip_storage` volume or the retained Helm `-clips` claim on
private local disk. Helm defaults to 10 GiB; set `managedClips.size` and
`managedClips.storageClassName` before installation. Only the Workshop mounts
the private directory at `/var/lib/prism3d/storage`. It holds `catalog.sqlite3`
and `clips/`, including Storage's hidden marker, even if Machines uses Postgres.
Never edit files there or expose the volume through a web server.

For the managed Workshop executable, `PRISM3D_CLIP_QUOTA_BYTES` optionally
limits managed charges on the primary location. Use the same value for
the server and offline migration. Each write costs at least 4 KiB. Reducing
the limit does not remove existing clips. `PRISM3D_CLIP_ARCHIVE_DIR` can
map the `archive` root key to an existing dedicated absolute directory
outside the Storage directory. Supply the mount and the variable together
in your deployment override. Include every enrolled root in stopped backups.
The mapping never creates or enrolls a directory, selects a policy, or
moves recordings. Use Settings → Storage to enroll a destination. Saving a
reusable storage policy is not approval to move existing recordings.

1. Stop the Workshop and back up its databases before enabling the option.
   Include the entire Storage volume in every subsequent stopped backup.
2. Start with the option enabled to store **new** clips. Existing inline
   recordings remain readable. Neither startup nor `prism3d migrate` copies them.
3. To move old clips, stop the Workshop and all other Machines writers. Keep
   the selected database available. Run `prism3d migrate-clips` once using the
   same image, UID, Machines settings, `PROJECTS_PROFILE=without_projects`,
   `PRISM3D_CLIP_STORAGE_DIR` and mounts as the server. In Compose, with the
   same project and overlays, use `run --rm --no-deps --entrypoint prism3d
   prism3d migrate-clips`. In Helm, use a one-shot pod with those settings and
   the same private claim subpaths while the StatefulSet is scaled to zero.
4. Restart with the same configuration. The command skips active edits; repeat
   offline after they finish. On failure, correct the cause and retry with the
   same stores. Each verified switch commits independently.

Binding persists even if the copy fails. Removing the option or using a different
catalog stops startup. Restore Machines, the catalog and the files together
from one stopped backup, not separately. To undo enrollment restore the
pre-enrollment backup; doing so loses later changes. A release stops new reads
of a removed version but does not immediately recover disk space. Keep room
for new recordings and do not delete apparent leftovers by hand.

## Upgrade and restore

Only upgrade in place if the target release lists your installed product
version as a supported starting version. A package rename does not add a
supported path. If compatibility is unknown, keep the existing installation
and use a separate, fresh installation for evaluation.

If the target Workshop release supports an upgrade from `2026.12.0-alpha.2`, follow the
[Workspace package upgrade](README.md#upgrade-the-workshop-from-2026120-alpha2).
Keep the same installation, owner databases, storage, and keys.

There is no upgrade or data import from a previous pre-Milestone 1 schema,
including older private Projects deployments and packages that already put
some owners in separate databases.
Keep the old release, databases, keys and files intact. Evaluate this release
under a new Compose project or Helm release with fresh databases and separate
Library storage. Don't reuse old volumes or claims, edit SQLx histories or
restore an old shared dump into an owner database.

**Machines rollback boundary:** On SQLite and PostgreSQL, `prism3d migrate`
or Workshop startup can record Machines migrations 9 (power labels) and
10 (terminal job index) before the server is ready, even without external
power or automation rules. A build that knows only migrations 1–9 refuses
the new database. If startup fails, keep the migrated
stores and recover forward with a compatible build. Do not remove the
migration record or start a second printer owner. To return to the older
build, first restore a verified, matching pre-upgrade backup of the stopped
installation, including its keys and files. Restoring that point discards
later writes, including any accepted after the newer build began serving.

**Filament rollback boundary:** On SQLite and PostgreSQL, opening inventory
can install migrations 5 (dryer completions) and 6 (assisted temperature
evidence) even if startup later fails or no monitor or rules are enabled.
A build with only migrations 1–5 refuses that store.
Keep the migrated store and recover forward, or restore a verified matching
backup of the complete stopped installation, keys and files before using the
older release. Restoring loses later changes. Never edit migration history.

**Storage rollback boundary:** Starting this release applies catalog migrations
15 and 16 (quotas, warnings and the suggested destination), even before anyone
opens Settings. A binary that only knows migrations 1–14 cannot reopen that
catalog. This includes catalogs used by Projects or managed clips, on SQLite
and PostgreSQL. To keep work accepted after startup, retain the upgraded
catalog, owner databases and destinations together and use a compatible build
or a forward fix. Reverting only the image is not a rollback. Restoring the
complete stopped backup with its matching older release loses later changes.

For ordinary restart or recreation, retain the existing volumes or claims,
installation keys, and file destinations. Do not use `down -v` on a retained
Compose installation. `restart` does not apply configuration changes; when
recreating containers, use the same project name, file list, and database
selection. For SQLite, preserve the whole database directory, including any
journal sidecars. Do not copy individual SQLite files while owners are writing.

For recovery of a compatible owner-database installation with PostgreSQL owners:

1. Record the release revision and image digests, origin, profile selection and
   owner-to-database mapping. Stop application writes and background workers, not
   Postgres. Confirm the old printer connection owner is stopped.
2. Export a separate encrypted backup for **each installed owner** in the
   Compose table above (or its external/Helm equivalent). Keep the matching
   settings encryption key, session key and provider files outside the dumps.
   Preserve `prism3d_settings` or the standalone settings-key file if used.
   When Projects is installed, preserve `projects_storage` in Compose or the
   `project-storage` claim in Helm, plus any other enrolled filesystem roots,
   S3 buckets, and matching trusted S3 configuration and key. Omit the temporary
   `/var/lib/project-storage/slices` directory, but keep the Slicer database even
   if server jobs are off. Preserve Projects, Slicer and the Storage catalog
   together, using stopped SQLite directories or separate PostgreSQL dumps as
   configured. Without Projects, keep the [local Storage registry](#storage-in-releases-without-projects)
   or the [managed timelapse volume](#managed-timelapses) and their enrolled destinations.
   If the workflow is enabled, preserve the Host
   grant history with its configuration and back up Production separately.
3. Start only the destination databases and restore each selected dump into its
   matching empty database. Use compatible images, the original origin and keys,
   and the saved release selection. In Helm use a new `existingSecret` naming
   the selected destination URLs (leave unselected owners' URLs unchanged). On
   Compose review `config --services` with the complete file list before
   starting the application. Don't run `down -v` on retained installs or reuse
   another installation's database claim.
4. Before starting an application that sends Storage warnings after a rollback
   of Host or Storage or when continuity is uncertain,
   [suspend warning delivery](#suspend-storage-warnings-during-recovery).
   Before reopening traffic, check health, sign-in, permissions, a known spool
   and label, and a Projects file if installed. Restoring one owner does not roll
   back its peers; reconcile references to records outside that restore point.
   Rotate the Host grant history after a divergent **Host** restore. Never start
   a second printer owner or replay equipment commands to verify recovery.

### Suspend Storage warnings during recovery

For standalone Filament (including Supervisor) and Printers without Projects,
the Storage worker can send at startup, before anyone opens Settings. If Host
or Storage has been rolled back or you cannot prove continuity:

1. With the application stopped, create an empty `warnings.suspended` file
   **beside** Storage's `catalog.sqlite3`, outside the managed roots. Use
   `PRISM3D_CLIP_STORAGE_DIR` for managed clips, otherwise `PRISM3D_STORAGE_DIR`
   or the default `prism3d-storage` directory beside the local owner database.
   Keep this marker on the mounted volume through every restart. A suspended
   worker does not prevent Storage Settings or normal admission.
2. Use a trusted pre-restore record of both owners and their installation
   history. Compare each location's `low_space_action` and `unavailable_action`
   with the original Host `notification_receipts` for caller `storage`, action
   ID and destination ID, including the destination revision and outcome.
   Check for newer episodes or claims absent from the restored copies.
   Preserve uncertain, failed and delivered evidence and the corresponding
   `notification_ledger`. Never delete receipts or infer non-delivery from
   a missing row. A matching installation ID alone cannot rule out rollback.
3. If you cannot establish a consistent history, leave the marker in place.
   There is no automatic repair or replay proof. Resume only after restoring
   verified consistent histories and reviewing active warnings and enabled
   recipients. Stop the application, remove the marker and restart. The marker
   only controls Storage warning delivery; it does not pause other workers.

### Export PostgreSQL owners

For example, export Workshop Machines into a protected `BACKUP_DIR` while
application services are stopped. Repeat for the installed owners, replacing
the service, role and database with the matching row in the table. For
standalone use `compose.filament.yaml` and `deploy/compose/filament.postgres.yaml`
with the standalone session key set.

```sh
umask 077
docker compose -p workshop -f compose.yaml -f deploy/compose/postgres.yaml exec -T machines-postgres \
  pg_dump -U machines -Fc machines > "$BACKUP_DIR/machines.dump"
# On the fresh destination project with only the selected Postgres running:
docker compose -p workshop-recovery -f compose.yaml -f deploy/compose/postgres.yaml exec -T machines-postgres \
  pg_restore -U machines -d machines --exit-on-error < "$BACKUP_DIR/machines.dump"
```

These are recovery inputs for [#622](https://github.com/prism3d-app/prism3d/issues/622),
not an online snapshot service. Independently timed dumps taken during writes
do not establish a consistent point across owners and file storage.

### Physical label acceptance

Use a reachable HTTPS alpha build. Print a spool and
a place label. With a signed-out browser, scan each using the native iPhone
camera and then the native Android camera. Confirm the expected hostname,
successful sign-in and return to the exact spool or place. Record each
device/OS, build, date and result separately on [#16](https://github.com/prism3d-app/prism3d/issues/16).
Do not post credentials or private addresses. A localhost browser test or
emulated phone is not a physical camera result.
