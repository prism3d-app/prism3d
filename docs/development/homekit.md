# Direct HomeKit climate sensors

The optional [Host provider](../../host/service/src/homekit.rs) is a
HomeKit Accessory Protocol (HAP) controller. It works over IP on Wi-Fi
or Ethernet, not Matter, Bluetooth or Thread. It needs neither Apple Home
access nor Home Assistant Core. This is the adapter for
[#599](https://github.com/prism3d-app/prism3d/issues/599), not an installed
setup screen. [#600](https://github.com/prism3d-app/prism3d/issues/600)
owns enrollment and configuration wiring. No package pairs or scans on
startup. Omit the adapter entirely for an unconfigured installation.

## Requirements

Use one **unpaired** direct accessory on a trusted device LAN. Verify its
physical identity, setup code and HAP port independently. Reserve a private
IPv4 address. `Connection::new` takes a socket address, not a URL: RFC 1918
only, excluding addresses ending in `.0` and `.255`, port 1024–65535.
There is no DNS lookup, redirect, mDNS browser or automatic device selection.
If using a separately obtained `_hap._tcp` record, `sf` bit 0 indicates
not paired. This is a hint, not authentication. Do not select an accessory
managed by another controller, including the Home Assistant HomeKit Device
integration. Never reset one to resolve a conflict.

| Distribution | Host setup |
| --- | --- |
| Home Assistant App | The App itself must reach the device IP and TCP port. Supervisor ingress authenticates the person, not the accessory. Supply a persistent, installation-specific Host settings key; without it do not enable pairing. No Core token, entity or proxy is used. |
| Compose | Allow outbound TCP from the application container. Check LAN and bridge routes for overlap. Preserve the Workshop `prism3d_settings` volume; for standalone Filament mount the [settings key](../../deploy/alpha/filament-standalone.md#optional-settings-key-for-ai-providers). |
| Helm | Allow egress from the application pod to the selected IP and port. Use `settingsKeySecret` with its `key` entry. Do not run simultaneous enrollment writers. No host networking, inbound Service or additional chart is needed. |

Use Host's checked `SettingsKey` (`PRISM3D_SETTINGS_KEY_FILE`, 64 hex digits).
Back it up separately from the Host configuration. Never put the setup code,
controller key, address or sealed record in a domain binding or API answer.

## Enrollment and restore

1. Under the Host configuration writer, reserve a **new** `Registration`
   (source, revision, generation, device and channel UUIDs). Only the trusted
   release supplies these IDs. Obtain `Administration::hold` with the original
   caller and Host authority for each bounded mutation. Retain the guard
   through commit or rollback; never cache it. Finish mutations even if the
   originating request disappears. Apply the usual
   [reverse checks](host-configuration-v1.md#home-assistant-forward-source-and-reverse-binding-checks)
   before retiring or replacing a source.
2. On explicit Admin confirmation, call `pair` once with the eight **digits**
   from the setup label, preserving leading zeros. Pair Setup (SRP-6a and
   signed long-term identities) has a 30-second deadline. The code is not
   sent or saved. A busy or already paired accessory can refuse setup
   (`Conflict`); stop. Do not retry codes, add another controller, or take
   ownership through an existing pairing.
3. Persist the returned encrypted bytes as a **pending** registration before
   service discovery. They bind the controller identity and secret seed,
   accessory ID and public key to the exact endpoint and registration via
   Host's authenticated encryption. `HomeKit::restore` opens this record
   without I/O. Keep this adapter private until a verified first poll.
   After discovery, replace the pending bytes with `snapshot` and mark the
   record active atomically **before accepting any binding**. The snapshot
   also pins the sensor service and characteristic IDs. Never restore a
   pending record as active. A successfully paired but unsupported accessory
   can still be explicitly unpaired.
4. Share the same adapter using [bind_devices](devices-v1.md#wiring-and-identity).
   On restart restore the active snapshot, not the old observations or PIN.
   Wrong settings key, altered ciphertext or changed registration fails
   closed. A new pairing or replacement needs new IDs and explicit rebinding.
   Reconcile after an uncertain restore; a clone with identical long-term
   keys and registry is indistinguishable. Do not assume an old backup is
   proof of ongoing authorization.

## Authenticated discovery and reads

`discover` and `poll` each open a fresh connection to the selected address,
perform Pair Verify (X25519 and Ed25519), and read encrypted `GET /accessories`
within eight seconds. No cleartext reading or fallback to Pair Setup.
The pinned `hap-crypto` state machines handle setup and verification. The
[wire boundary](../../host/service/src/homekit/wire.rs) uses the actual
`hap-transport` 1.3.1 record functions for ChaCha20-Poly1305. Its high-level
API buffers unbounded responses and detaches a reader task. The bounded
adapter uses the library's doc-hidden re-export of the same codec instead.
It is not a stable API: review the pin on upgrade and switch to a supported
bounded interface when available. Cap pairing responses at 4 KiB and the
accessory database at 64 KiB including HTTP framing.

Only AID 1, no bridges. Read at most one paired-readable (`pr`) sensor per
role, with a float value inline in the database:

| Service | Characteristic | Observation |
| --- | --- | --- |
| `8A` Temperature Sensor | `11` Current Temperature | Celsius |
| `82` Humidity Sensor | `10` Current Relative Humidity | 0–100 percent |

There is no generic characteristic access, control, power or energy role.
Only healthy fresh readings appear in discovery. Names and order do not
identify anything. Missing or invalid values, sensor faults, and transport
loss produce explicit unavailability on enrolled channels, never zero.
Busy and malformed Pair Verify replies also cause an outage, not a reset.
Duplicate identity, a reused characteristic under a different service or
rejected authentication blocks the source. On `Ambiguous` or `SourceChanged`
from polling or discovery, stop scheduling and persist the new `snapshot`
under the Host configuration fence. It seals the quarantine decision and
outage identity with the pairing. If interrupted before saving, fail closed:
do not resume from an earlier snapshot without Admin reconciliation.
Never discard the pinned registry and learn a replacement.

The enrollment owner must schedule `poll` once per accessory every 30 seconds;
the adapter installs no poller. Check `Poll.status`
**and** process `Poll.samples` on failure. Publish each selected sample once
using `HomeKit::publish` with the registered writer and grant from
[device measurements](devices-v1.md#recording-and-access). This uses the
shared publisher, but allows the exact sealed outage through the source
fence during quarantine without opening live access. Retrying a quarantined
poll after restart yields that same incident, not a new observation.
Time is Host request time, not a device timestamp. A reading expires after
90 seconds. A later poll reconnects after transport loss; delayed or tied
polls cannot undo a gap.

## Removal

Acquire `Administration::hold`, then `removal` with the exact source version
and the release's `SourceBindingChecks`. Omit only owners that are not
installed. This acquires the exclusive registration fence **before** checking
for bindings and refuses bound or unverifiable owners. Keep the returned
`Removal` through the chosen operation and Host commit or rollback. A pending
edit must recheck the source after the fence is released.

- `revoke` disables the exact registration locally, even offline. Delete its
  encrypted record and retire its generation. This does **not** remove the
  controller on the accessory or invalidate copies in backups.
- `unpair` requires separate explicit confirmation. It verifies the peer
  and lists pairings. Only a single admin matching this controller's ID and
  public key qualifies. Last-admin removal can also remove non-admin peers
  and return the accessory to pairing mode, so refuse shared or unverifiable
  lists. Prevent concurrent administration: HAP cannot make list and remove
  atomic. Prism3D requests removal of its own ID only, never a factory reset.
  On acknowledgement delete the record. If the list check fails, no removal
  is sent; local revocation remains available.
- A lost final setup reply, interruption during persistence or lost removal
  acknowledgement can leave local and device state different. Treat this as
  uncertain. Disable access, retain any sealed recovery record privately,
  and reconcile with the accessory owner. Never automatically replay setup
  or removal. If the settings key is lost, local deletion cannot perform a
  verified remote unpair.

Run `cargo test --locked -p prism3d-host --lib homekit::`. The
[loopback accessory](../../host/service/src/homekit/tests/accessory.rs)
and shared sensor conformance cases require no real hardware, public discovery,
Core or Apple account. This does not validate physical devices or installed
distribution workflows.
