# MQTT telemetry

The [Host provider](../../host/service/src/mqtt.rs) subscribes to one
explicitly configured device on an external MQTT 3.1.1 broker. It reads
temperature, relative humidity, power and cumulative energy. It is **not**
the transport for internal events, an MQTT bridge or a topic browser. It
never publishes, including on reconnect. A topic name cannot verify the
physical ownership of an outlet, so this provider offers no switch.

This is the provider boundary for [#596](https://github.com/prism3d-app/prism3d/issues/596).
The shared Settings and enrollment workflow belongs to
[#600](https://github.com/prism3d-app/prism3d/issues/600). No package starts a
broker or connects by default.

## Broker and device setup

1. Use a trusted broker on an isolated LAN. Reserve a private IPv4 address
   (RFC 1918, excluding addresses ending in `.0` or `.255`). The adapter uses
   TLS on port 8883, no DNS, URL redirects, WebSockets or plaintext fallback.
   Supply the issuing CA certificate in DER format. The broker certificate
   must include the chosen IP address as an IP subject alternative name.
2. Give the subscriber a separate username and password. Allow it to read
   **only** the selected topics and deny all publishing. Grant write access
   only to the enrolled device or its trusted telemetry exporter. TLS proves
   the identity of the broker, not which client published a message.
3. Map one availability topic and 1–32 distinct measurement topics beneath
   one device prefix. Use exact, case-sensitive paths, at most 192 ASCII
   bytes each. Use letters, digits, `-`, `_` and `.` in nonempty segments.
   `.` and `..`, MQTT wildcards, `$SYS`, `$share`, and segments named
   `prism3d`, `cmd`, `cmnd`, `command`, `commands`, `set` or `request` (any
   case) are refused. Do not reuse status, command or feedback topics.
4. Synchronize clocks. Report both availability and measurements every
   30 seconds or sooner. Use UTF-8 JSON objects, at most 4096 bytes, with
   an explicit UTC observation time. No extra fields or positional arrays.
   The subscriber requests QoS 0. Retain the last report if useful; receipt
   of a retained message is not a new observation.

For example, with the prefix `shop/bench`:

| Topic | Example payload |
| --- | --- |
| `shop/bench/online` | `{"observed_at":"2026-12-01T12:00:00Z","online":true}` |
| `shop/bench/meter` | `{"observed_at":"2026-12-01T12:00:00Z","value":0.042,"unit":"kW"}` |
| `shop/bench/total` | `{"observed_at":"2026-12-01T12:00:00Z","value":1500,"unit":"Wh"}` |

The two measurements above mean 42 W and 1.5 kWh, not 1,500 W. A mapping
selects the quantity. Choose a **cumulative** counter, never a daily or
interval subtotal. Accepted units are `°C`, `°F`, `K` for temperature; `%`
for relative humidity; `mW`, `W`, `kW` for power; and `Wh`, `kWh`, `MWh`
for energy. Non-finite numbers, future timestamps, negative power or energy,
temperatures below absolute zero, and humidity outside 0–100 are invalid.

## Distribution requirements

| Distribution | Where the connection originates |
| --- | --- |
| Home Assistant App | Allow the App itself to reach the private TLS endpoint. Neither the Supervisor proxy nor a Core token supplies MQTT access. Ingress still verifies the person. |
| Compose | Allow the application container to reach the broker IP. Avoid overlapping container and device subnets. No broker service or published port is required. |
| Helm | Allow outbound TCP 8883 from the application pod to the selected IP. No inbound Service or broker chart is required. |

## Release wiring and recovery

Start with `Mqtt::default()` and register it using
[`bind_devices`](devices-v1.md#wiring-and-identity). Only trusted Host
configuration code constructs `Connection` and `Registration` and calls
`configure`. Credentials, addresses and topics must stay out of domain
bindings. Use `None` for first enablement and the exact current
`SourceVersion` for replacement or `disable`. Retain the adapter for the
connection lifetime. Share it across registered consumers, not one
connection per assignment or browser.

Persist opaque source, generation, device and channel IDs. Rotate the
configuration revision on every change. Credential rotation on the same
broker and topics keeps the series, not the last live value. Changing the
broker, device or mapping requires a new generation and explicit review.
Keep the same adapter across disable and re-enable: it rejects retained
reports from before re-enablement. This in-memory cutoff does not survive
process restart; after an uncertain restore reconcile the generation before
enabling subscriptions.
Never reuse a retired revision or generation. Apply the same
[reverse binding checks](host-configuration-v1.md#home-assistant-forward-source-and-reverse-binding-checks)
before removal or replacement. Do not infer continuity from topic names.

Each connection starts with a clean session. Subscription is all or nothing:
early messages update private slots until every exact filter is accepted.
Transport loss causes an outage; the adapter reconnects with exponential
backoff (1–60 seconds, reset after 15 seconds of subscribed uptime) and
subscribes again. It has no command queue or last will. QoS 0 has no delivery
guarantee; the live slots are not a journal.

Only fresh, available measurements appear in discovery. Existing assignments
can report stale or unavailable data. Reports expire 90 seconds after the
original observation, not the time of delivery. An offline or expired
heartbeat prevents use of the device's readings. Recovery needs a new
heartbeat and a measurement newer than the outage, in either delivery order.
The adapter checks publisher timestamps against wall time but remembers the
latest Host time seen for expiry and local failures. Moving the clock back
cannot undo an observed outage.
An equal replay cannot refresh the deadline; contradictory values for one
instant are ambiguous until a newer report. Other healthy channels remain
discoverable. Neither an outage nor malformed input means zero. One physical
channel must produce at most one value per timestamp.

Run `cargo test --locked -p prism3d-host --lib mqtt::`. These cases use the
real client, a disposable loopback TLS broker and the shared device
conformance suite. They require no Core, external broker or live hardware.
