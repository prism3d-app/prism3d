# Matter sensors and dedicated outlets

The [Host provider](../../host/service/src/matter.rs) talks to a **dedicated,
operator-managed [Matter.js Server 1.6.2](https://github.com/matter-js/matterjs-server/releases/tag/v1.6.2)**
through its [schema 15 WebSocket API](https://github.com/matter-js/matterjs-server/blob/v1.6.2/docs/websockets_api.md).
It does not use Home Assistant Core, ingress as a controller, or the HA device
provider. No distribution installs, starts or needs this controller by default.
This is the Rust provider boundary; [#600](https://github.com/prism3d-app/prism3d/issues/600)
owns the shared Settings and installed enrollment flow. Merely mounting a
socket does **not** enable Matter in a released package.

## Controller and network

1. Use one dedicated controller, a new fabric and a single trusted Host
   writer. Do not share an HA Matter Server, import test nodes, attach other
   API clients, or run overlapping replicas. Give the controller its own
   persistent, owner-only directory (`/data`, mode `0700`). It owns the CA,
   operational credentials, node allocation, attestation, CASE sessions and
   device subscriptions. Keep its keys and backups out of Host, logs, Git,
   domain databases and the shared socket volume.
2. Follow the upstream [CLI](https://github.com/matter-js/matterjs-server/blob/v1.6.2/docs/cli.md)
   and [container](https://github.com/matter-js/matterjs-server/blob/v1.6.2/docs/docker.md)
   instructions, with **only** these listener settings. For example, pass
   these arguments to the server:

   ```text
   --listen-address /run/prism3d-matter/ws.sock
   --storage-path /data
   --disable-dashboard
   --disable-ota
   ```

   Leave automatic subscription enabled. Use production attestation roots
   and keep the Distributed Compliance Ledger and revocation data current.
   Never enable test-net DCL or skip attestation. Do not add TCP listeners
   via arguments or environment: the unauthenticated default binds all
   interfaces. Verify only the Unix listener starts. No proxy or port
   publication is needed.
3. Mount an otherwise empty local Unix socket directory at
   `/run/prism3d-matter`. The controller owns it (`0750`) and creates
   `ws.sock` with umask `0007` (or restrict to `0660`). Give only Host
   membership in the dedicated client group and a read-only mount. Connecting
   needs socket write permission, **not** a writable directory. Protect
   parent directories and prevent group/other replacement. Host checks
   directory and socket types, permissions, common UID/GID and peer UID.
   It accepts no paths, URLs or IPs from configuration. Socket access is
   equivalent to fabric administration.
4. Before handing the controller exclusively to Host, obtain the exact
   64-bit `compressed_fabric_id` from the initial server-info frame over
   that private socket. Pin it with `Matter::new(Fabric(...))`. Do not use
   the ordinary `fabric_id`, truncate through a JavaScript number or adopt
   a new fabric on reconnect. Keep controller timezone stable: the API
   reports commissioning time in local time.

**Device network, not Prism3D infrastructure.** The controller needs working
local IPv6, multicast DNS/DNS-SD (UDP 5353), routes and firewall access to
the advertised Matter UDP endpoints (normally 5540), and an accurate clock.
Allow access to production certificate and revocation sources. Use devices
already on Ethernet, Wi-Fi or a routed Thread network with a compatible
Thread border router. Put the accessory in commissioning mode; for an
already commissioned device open a multi-admin window with its current
administrator and use the new code. No BLE onboarding, Wi-Fi password or
Thread dataset provisioning in Host. Prism3D does not scan the network.

| Distribution | Setup and limits |
| --- | --- |
| Compose | On a Linux host run the controller separately with access to the device network (often host networking for the controller only). Use a persistent private `/data` volume and bind the socket directory into the application container read-only. Map the group ID explicitly. Do not expose 5580. |
| Helm | Use one controller and one Host on the same kernel. For a sidecar, share an `emptyDir` only for the socket and give the controller a separate private persistent volume. Set group IDs, modes and umask explicitly; avoid `fsGroup` rewrites granting directory write. The CNI must support the device network. Do not create a Service for the socket or grant the whole pod host networking just to add Matter. |
| Home Assistant App | [No Prism3D App ships today](home-assistant-releases.md). An App would need a co-located dedicated controller and a private socket mount with the same permission checks. Without those, this provider is unavailable. Supervisor ingress verifies people only; a Core token, the stock Matter App's TCP endpoint and a broadly shared `/share` directory are not substitutes. |

## Enrollment and recovery

Use `bind_devices` and the [Host authority and binding fences](devices-v1.md#who-checks-what).
Only trusted Host configuration code holds the adapter. Use the original
`Caller` and Host `Authority` for pairing, review, revocation and removal.

1. `commission` submits the 11- or 21-digit manual code once with
   `network_only: true`. The controller discovers and authenticates the
   accessory and adds it to **its** fabric. Never persist the code or log
   protocol payloads. Save the `Pairing` receipt privately. No role is
   authorized yet. A lost answer or timeout can leave a joined node;
   reconcile the controller inventory before any further attempt. The
   controller can continue commissioning after a client timeout.
2. After the controller reports available, `review` checks the specific
   endpoint against a direct device read. Choose `Access::Monitor` unless
   the operator explicitly verified a dedicated printer outlet. Inspect
   `Enrollment::roles()`; no matching role is `Unsupported`. Require Basic
   Information UniqueID, an operational unicast node, and a non-bridge
   endpoint with the expected Descriptor device types. A commissioned but
   unsupported accessory is not automatically removed or adopted. Reconcile
   such nodes directly at the controller with Host stopped.
3. Under the Admin and configuration fences persist `Enrollment` and the
   opaque `Registration` keys, not samples. Never accept an enrollment
   blob from a browser. Call `configure(None, ...)` on first activation
   and ordinary restart. Reuse the registration and enrollment after
   restart, **never** the previous live values. Call `configure(Some(old),
   ...)` with the exact prior `SourceVersion` to rotate. Every change needs
   a new revision. Replace equipment, access or physical mapping only with
   a new generation, after retirement and explicit rebind.
   Never reuse a retired revision or generation. After uncertain restore
   or divergent backups, keep Host disabled, reconcile both stores and
   retire the generation before resuming. Even a matching identity cannot
   detect a clone of the entire fabric and Host store.
4. For removal **or replacement**, detach bindings first. Call `retire`
   with the exact revision and `SourceBindingChecks` for all installed owners
   (never omit an unavailable owner). It acquires Admin and exclusive source
   fences before checking both owners. Keep the `Retirement` guard through
   the durable Host transaction. Drop on rollback. On commit immediately
   call `Retirement::revoke` before yielding, even if the caller disconnected.
   This stops local access without contacting the device. Never restore the
   retired registration. Configure any replacement from `None` with new IDs.
   Keep the old enrollment for removal. `remove` verifies the same
   device again and requests `remove_node`. No automatic replay on loss.
   Success confirms **controller removal only**: the server may have
   forgotten a device that failed to drop its fabric. Verify membership
   with the device administrator; remove the fabric or reset the accessory
   per vendor guidance if needed. Revoking Host access does not erase keys
   from the controller or remove other fabrics.

## Capabilities and failure behavior

One selected endpoint per registration. Paths below are decimal
`cluster/attribute`; no vendor commands, groups, bridges, generic passthrough
or intermittently connected devices requiring deferred commands.

| Device type | Attribute | Evidence |
| --- | --- | --- |
| Temperature Sensor `0x0302` | `1026/0` | hundredths of a degree → °C |
| Humidity Sensor `0x0307` | `1029/0` | hundredths of a percent → 0–100% RH |
| Electrical Sensor `0x0510` or On/Off Plug-in Unit `0x010a` | `144/8` | nonnegative active mW → W |
| Same | `145/1`, struct tag `0` | cumulative imported mWh → kWh, not periodic or exported energy |
| Dedicated On/Off Plug-in Unit only | `6/0` | boolean state, separate from metering; require one relay and both absolute commands |

`start_listening` subscribes to the dedicated controller. Its cached
inventory and events are not timestamped evidence. Changes prompt a fresh
fabric-filtered `read` without data-version filters; quiet devices refresh
after 20 seconds. Read time is the Host request start, not the time a
viewer asks. A sample expires after 45 seconds. Only fresh roles appear
in discovery. Missing, null, malformed or invalid measurements and lost
subscriptions produce explicit outages, never zero or off. The worker
resubscribes after two seconds on transport failure.

**Quarantine is local to the running registration.** Host must monitor the
adapter's `Provider::discover` result (a local snapshot). `Ambiguous`,
`SourceChanged` or `Unsupported` there means the source is blocked; a
transport outage is `Unavailable`. The same block stops `hold` and revision
rotation. Persist the block alongside, not inside, the serialized `Enrollment`.
Never restore a blocked registration or clear a block on a new report.
Retire and review under a new generation. The adapter has no durable store:
if shutdown was unclean or the last status could not be persisted, treat
custody as uncertain and reconcile before calling `configure` again.

Only an explicit authorized Machines action can send an absolute On or
Off. Host retains permission, source and exclusive binding guards; rechecks
the pinned fabric, commissioning receipt, live UniqueID, type, relay and
fresh state; and dispatches once on that same connection. Never switch a
shared strip, light or dryer. The controller has no atomic compare-and-send
against an external administrator; exclusive custody of the controller
and its persistent state is essential. Acknowledgement is not a new
observation. A lost reply consumes the reading: reconcile by fresh read,
not retry.

Run `cargo test --locked -p prism3d-host --lib matter::`. The Rust simulator
exercises the actual WebSocket adapter and shared provider suite over
disposable Unix sockets. It simulates the controller and accessory, not
Matter cryptography, radio transport or installed distributions.
