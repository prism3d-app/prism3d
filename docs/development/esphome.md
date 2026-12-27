# Direct ESPHome sensor subscriptions

The [Host provider](../../host/service/src/esphome.rs) connects to one
explicitly enrolled node through the [native API](https://esphome.io/components/api/).
It is read-only. It needs neither Home Assistant Core nor a broker and starts
no worker or socket when disabled. This is the provider for
[#597](https://github.com/prism3d-app/prism3d/issues/597), not a new
installation setting. [#600](https://github.com/prism3d-app/prism3d/issues/600)
owns shared enrollment and binding screens.

## Node and network

1. Reserve an RFC 1918 IPv4 address (not ending in `.0` or `.255`). Verify
   the node's unicast MAC independently. Use the default native API port
   6053. No DNS, multicast discovery, redirects, proxies or arbitrary ports.
2. Use firmware with API 1.14–1.19. Configure a **different random 32-byte
   key per node**, standard padded base64. For example, reference the key
   in the node's protected secrets file:

   ```yaml
   api:
     encryption:
       key: !secret bench_api_key
   ```

   Host needs that same key. Protect it like a control credential: other
   clients with this key may be able to operate equipment. The provider
   requires Noise authentication and encryption. No plaintext or legacy
   password fallback. ESPHome removed API passwords in 2026.1.
3. Give each selected sensor a distinct name and a periodic report, ideally
   every 30 seconds or sooner. Use enabled root-node sensors with no
   diagnostic or configuration category. Unnamed entities are skipped.
   A duplicate sensor key, or two compatible sensors with the same
   name or nonempty object ID, makes the inventory ambiguous.
   Leave a connection slot free
   for the Host subscriber and another for a concurrent draft probe.

| Distribution | Reachability required |
| --- | --- |
| Home Assistant App | Allow outbound TCP 6053 from the App itself to the node. Supervisor ingress still verifies the person; neither its token nor the Core ESPHome integration is used for the node. |
| Compose | Route from the application container to the device LAN. Avoid overlapping bridge and LAN networks. No published port or additional container. |
| Helm | Permit egress from the application pod to the reserved IP on TCP 6053. No inbound Service, sidecar or discovery relay. |

| Device class | State class | Accepted units | Published unit |
| --- | --- | --- | --- |
| `temperature` | measurement | °C, °F, K | °C |
| `humidity` | measurement | % | % relative humidity |
| `power` | measurement | mW, W, kW | W |
| `energy` | total increasing | Wh, kWh, MWh | cumulative kWh |

Verify that a selected counter is cumulative, not a daily or interval
subtotal. Units alone cannot prove this. No subdevices, switches, commands,
Home Assistant services or generic packet forwarding. The provider ignores
requests for Home Assistant time; use a separate time source if the node
needs a synchronized clock. The node sends
all subscribed states; Host retains only the selected measurements.

## Host enrollment

Follow [device wiring and identity](devices-v1.md#wiring-and-identity).
Only trusted Host configuration code acting for a verified Admin may:

1. Construct `Connection::new(ip, mac, key)` with six MAC octets. Call
   `probe` to authenticate, check the encrypted device information and
   list compatible sensors. Review `Sensor::name()` and `capability()`.
   Persist the **complete serialized Sensor** for each reviewed channel
   with the private Host configuration. Never reconstruct it from labels,
   discovery order or client input. Keep the key, addresses, MAC and wire
   metadata out of bindings, logs and consumer contracts.
2. Construct `Registration::new(version, generation, device, selected)`
   with the persisted opaque IDs and 1–32 `(ChannelId, Sensor)` pairs.
   Create one `EspHome::default()`. After the probe, use `Administration::hold`
   with Host authority, the original caller and the release's registered
   `SourceBindingChecks`. Await `prepare(admin, None, registration, connection)`.
   Apply the returned `Change` after committing the Host configuration.
   Register that same provider through `bind_devices` for each authorized
   owner. Configuration starts a background worker; it is not evidence of
   a successful subscription. Discovery offers only fresh readings.
3. On restart use the same Admin-gated path to restore the reviewed
   registration, not live readings. Use
   `prepare(admin, Some(version), registration, connection)` for replacement
   or `prepare_removal(admin, version)` for removal, passing a fresh Admin
   hold and the exact current `SourceVersion`. Both acquire an exclusive
   fence against binding edits **before** the bounded
   [reverse binding checks](host-configuration-v1.md#home-assistant-forward-source-and-reverse-binding-checks).
   Register every installed owner even if unavailable. Keep the returned
   guard through Host commit. Drop it on refusal or rollback. Once committing, retain
   ownership even on request cancellation and call `Change::apply` immediately
   after success. No second writer or binding edit can enter in between.
   Never reuse a revision. Key rotation clears live slots, not series.
   Issue a fresh generation and require explicit rebinding for a different
   address, node, channel mapping or changed sensor. A source hold fences
   configuration changes, not ongoing telemetry.

## Reconnect and freshness

Every connection authenticates anew, verifies the MAC inside Noise and
finishes a bounded inventory before subscribing. Limit: 10 seconds,
256 entities, 8 KiB per encrypted frame. A numeric key routes state within
one node only. Host also compares the reviewed fingerprint of node identity
and the complete known sensor descriptor, including object ID when supplied,
name, unit and state class. A missing or changed selection or ambiguous key
stops the running subscription until reviewed reconfiguration. Even renaming a
sensor can require review. **The conflict latch is in memory.** Restoring the
reviewed descriptor after restart rejects a continuing mismatch, but cannot
detect a change that reverted while stopped. Host enrollment must persist a
known conflict and require Admin review before reactivation, including after
restart or credential rotation; the adapter itself owns no durable storage.
No protocol can distinguish cloned credentials,
MAC and metadata or physical rewiring behind an unchanged descriptor.
Retire the generation whenever continuity is uncertain.

The API sends no measurement timestamps. Host **discards the initial
available state per selected sensor on every subscription** because it can
be cached. A subsequent report uses Host receipt time, not the time of
physical sampling. A backwards Host clock adjustment cannot revive expired
readings; new available reports wait for UTC to catch up.
An on-change-only sensor can therefore remain unavailable
after reconnect until it changes, then become stale again after 90 seconds.
A ping does not renew a reading. Missing state, invalid values or loss of
transport mean unavailable, not zero. A 15-second ping requires an answer
within the next interval. Transport failures back off from one to 60 seconds
and retry with the same trust settings. These live slots are not a history
or a durable delivery queue.

Run `cargo test --locked -p prism3d-host --lib esphome::`. The
[loopback responder](../../host/service/src/esphome/tests/peer.rs) drives
the production client and shared conformance cases. No workshop, Core,
installed package or physical device is involved.
