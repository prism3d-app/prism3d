# Tasmota over local HTTP

The [Host adapter](../../host/service/src/tasmota.rs) implements
[device capabilities v1](devices-v1.md) for one explicitly enrolled, single-channel
Tasmota meter or dedicated plug. No broker, gateway, Home Assistant Core or
external collector is involved. This is the provider boundary, not an installed
Settings screen. [Settings](https://github.com/prism3d-app/prism3d/issues/600)
owns enrollment; [Filament](https://github.com/prism3d-app/prism3d/issues/592)
and [Machines](https://github.com/prism3d-app/prism3d/issues/593) own the bindings.

## Connection requirements

1. Use a trusted, isolated device network. Reserve a private IPv4 address
   and independently check the expected Wi-Fi MAC. The adapter accepts
   RFC 1918 literals except addresses ending in `.0` or `.255`. It uses
   TCP port 80, no DNS, proxy, redirect, URL override or automatic retry.
2. Enable Tasmota's [web command interface](https://tasmota.github.io/docs/Commands/).
   Use firmware supporting HTTP Basic authentication as `admin` and the
   default `ON`/`OFF` responses. Supply the web password through Host's
   protected connection configuration, not in a URL or a domain binding.
   **HTTP is unencrypted.** Basic authentication and checking a reported
   MAC do not protect against an impersonating peer or a hostile LAN.
3. Select `Access::Monitor` for a dryer or any meter-only use. Only select
   `Access::DedicatedOutlet` for a verified single printer outlet with a
   web password. Multi-relay responses and conflicting relay identities
   are refused. Do not use a light, group, shared strip or a dryer as a
   printer outlet. The command can cut power during printing or cooling.

| Distribution | Required reachability |
| --- | --- |
| Home Assistant App | The App itself needs a route to the plug. Supervisor ingress authenticates people; neither Core nor its proxy carries Tasmota requests. |
| Compose | The application container, not the browser or just the Docker host, needs access to the device LAN. Avoid overlapping bridge and LAN subnets. |
| Helm | Permit egress from the application pod to the selected device on TCP 80. No inbound Service or broker is needed. |

## Release wiring

Keep one `Tasmota` per configured connection. Construction does no network
I/O. Host supplies `Connection::new` and the persisted `Registration`
(source and configuration revision, device generation, opaque device and
physical channel IDs, and enrolled roles). Share the instance through
`bind_devices`, not the connection details. Omit the adapter when unconfigured.

Start an unprobed device with `Enrolled::default()`. After verified discovery,
persist `Tasmota::registration()` under the Host configuration fence before
accepting a binding. Store the serialized `enrolled` field alongside the IDs.
Restore those roles on startup, not the last values or their freshness.
An unreachable plug or missing counter then yields an explicit outage for
each affected binding, not a change of identity. Discovery only offers fresh
roles. A replacement starts with its **own** enrollment; never copy the old
device's role set to a new generation.

Use `replace` with the expected version under the Host configuration fence.
Issue a never-reused revision for every change. Credential rotation on the
same device clears live samples without rebinding. A new address or device
requires a fresh namespace and explicit rebinding. A MAC mismatch or ambiguous
relay quarantines the connection until replacement; never adopt a newly
discovered device at the old address. Retire old writers and reconcile
identity after restore before scheduling work.

The release's trusted publisher calls `poll` once for the device, not once
per binding. Use a five-second cadence when enabled; readings expire after
ten seconds. Each HTTP request has a three-second deadline and a 32 KiB
response limit. Use the Host request time rather than an unsynchronized
device clock. A delayed or tied poll cannot replace newer evidence. Keep the
last poll time for the running generation even when there are no samples,
credentials rotate or an uncertain command consumes the switch reading.

- [Status 0](https://tasmota.github.io/docs/JSON-Status-Responses/) supplies
  `StatusNET.Mac`, scalar `StatusSNS.ENERGY.Power` (W), `Total` (cumulative
  kWh) and, for explicit outlet access, `StatusSTS.POWER` or `POWER1`.
  Missing readings on a known channel become unavailable, never zero.
  Daily subtotals, per-phase arrays and customized relay names are not supported.
- Check `Poll::status()` **and** handle its samples. A failed HTTP probe
  produces outages for known roles. If there is no trustworthy source,
  binding or coverage, report the gap. Submit each selected measurement once
  via `devices_v1::publish`. Do not publish switches as measurements.
- For [automatic dryer input](observations-dryer-inputs-v1.md#reverse-binding-read-and-pair-submission),
  read Filament's assignments before polling. After I/O take the current
  source hold and Filament's unchanged-assignment hold, in that order. Use
  `Poll::dryer_input` for each held scope. Retain both fences through
  submission. The optional counter comes from the same HTTP response.
  A retry uses the same input ID. Only Filament decides what constitutes a session.
- Only an explicit authorized `Devices::set_switch` may send `Power1 ON`
  or `Power1 OFF`. Recheck that anonymous status is refused, then verify
  the authenticated MAC, relay state and freshness before the single handoff.
  Tasmota does not make these checks and switching atomic. A missing or
  contradictory reply is uncertain. Never retry it automatically. Before the
  handoff, cancellation prevents the send. Once dispatched, the bounded HTTP
  operation owns the source, permission and binding guards until it finishes,
  even if the caller goes away. Lost responses require a new poll. Even an
  acknowledgement leaves the last observed state unchanged until a new poll.

Run `cargo test --locked -p prism3d-host --lib tasmota` for the shared
conformance cases and [loopback plug scenarios](../../host/service/src/tasmota/tests.rs).
The tests exercise the real HTTP client and protocol parser without accessing
any workshop. They are not evidence of hardware or package validation.
