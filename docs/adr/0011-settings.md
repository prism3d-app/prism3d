# Keep each setting in the service that acts on it

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-06

## Context and Problem Statement

Where does workshop configuration live when more than one service acts on it?

## Decision Drivers

- Settings is one of the main screens.
- Notification providers and Home Assistant are configuration. They are not services.
- A service should not read another service's private configuration to do its own work.
- The deployment provides databases, identity providers and allowed filesystem roots. Storage manages locations within those limits.

## Considered Options

- One settings service that stores every key
- Each service stores the configuration it acts on, and one screen edits those APIs
- Deployment files as the only configuration, with no settings screen

## Decision Outcome

Chosen option: "Each service stores the configuration it acts on, and one screen edits those APIs", because the screen stays whole and the value stays next to the code that uses it.

`/settings` is the Settings app, which every release includes ([ADR 0010](0010-running-services.md)). It has screens only. It owns the common sections and shows the sections each installed app contributes, and it calls each service. There is no settings process.

The Settings screens are one way to change configuration, not where it lives. An app's configuration, and what it needs in order to run, belong to the service that acts on them. An app works when the Settings screens are absent.

Machines stores printer alert choices and templates. Host stores the [notification destinations](#notification-delivery) shared across apps. Filament stores drying defaults, place sensors and catalog snapshot settings.

The workflow stores its queue rules. The slicer stores its address. Projects stores model-site credentials. Those sections appear when the service is configured. They are not a second settings screen.

When several areas need the same connection, the host runs the shared implementation. For example, the host runs model requests in every release ([ADR 0027](0027-one-ai-provider.md)). One settings screen does not give another service access to a credential.

The deployment configures the databases and [identity providers](0004-oidc-sign-in.md). The app stores no sign-in passwords.

The deployment configures optional [OpenTelemetry export](0001-runtime-baseline.md#operational-telemetry), not the external observability platform itself. Workshop users do not need an observability account or connection to configure a device or automation.

### Managed storage

[Storage](0029-managed-storage.md) owns named destinations, credentials, quotas and location health. Only an Admin may register, probe or change a shared location. Settings offers deployment-approved roots, not arbitrary paths, and never returns saved credentials. Storage encrypts S3 credentials with a deployment key kept outside its database.

The consuming module owns the choice of location for its records. For example, Projects can offer writers an authorized destination picker without exposing connection settings. Changing the default for new projects does not move old ones or change where Observations writes archives.

Settings lets an Admin define reusable [storage policies](0029-managed-storage.md#automatic-storage-tiering) with primary and archival locations, age or capacity triggers and warning thresholds. Show which content would move before applying a rule to existing data. Report blocked transfers and low space without changing the owning module's retention rules.

### Notification delivery

Use one Host operation for [job and power alerts, Storage warnings](https://github.com/prism3d-app/prism3d/issues/9) and [rule actions](0010-running-services.md#user-defined-automations). A printer-only sender would require Machines just to notify on a drying session in standalone Filament. Do not start a notify process or copy credentials into each app.

- An Admin configures destinations once in Settings. Host owns enablement, destination revisions, credentials and delivery receipts. ntfy takes a server, topic and optional token. Home Assistant uses the shared connection and a configured notification service, defaulting to `persistent_notification.create`. No Home Assistant connection is needed for ntfy.
- Machines decides which job milestones and power alerts to send, which configured providers receive them and whether to include a photo. Storage decides when a warning begins or clears. Automations records the outcome of a rule. Each caller supplies only the authorized content for its purpose, a destination reference and a stable action ID. No caller supplies a URL, token or arbitrary service call. Storage warnings carry neither private paths nor photos.
- Host checks caller scope and the enabled destination revision before sending. Deduplicate by caller, action and destination. Record an attempt before external I/O. Reconcile a lost reply by that identity; if delivery might have occurred, report uncertainty rather than retrying blindly or promising exactly-once delivery. Retry only known non-delivery within a bound. A failed destination cannot block machine control, Storage admission or snapshots. Internal wake-ups are not user alerts.

### Device providers

Home Assistant is the first device provider, not a platform dependency. Today storage climate, automatic dryer monitoring and external printer outlets use its integration. The target is for a module to request a capability, such as temperature, humidity, power in watts, cumulative energy in kWh or a controllable switch. A power meter does not imply a switch.

[Milestone 1](https://github.com/prism3d-app/prism3d/issues/585) includes Home Assistant, direct Tasmota over HTTP, generic MQTT, native ESPHome, Matter and HomeKit providers. Only the MQTT integration needs access to the user's external MQTT broker. It is not the transport for Prism3D's own rules.

The release registers provider adapters in Host. Host owns each connection's identity, revision, protected credentials and pairing state. The adapter handles discovery, protocol details and reconnects. Only an Admin may configure, discover, pair, revoke or rebind. Keep addresses, access codes and tokens out of consumer contracts. Discovery is not authorization.

The domain owns the binding, not a copy of the connection. Machines binds printer sensors and dedicated outlets; Filament binds place climate and dryer meters. A rule references an authorized binding, not a vendor entity. Keep these identities distinct:

- **Connection and source.** Validate the exact Host source and configuration revision from discovery. Hold that version through the local binding commit, including the domain's own revision and permission checks. A notice or a second lookup cannot close the race. Preserve the [reverse checks on removal and replacement](../development/host-configuration-v1.md#home-assistant-forward-source-and-reverse-binding-checks).
- **Series.** Submit each [measurement](../development/observations-measurements-v1.md#submission) once per source generation, device, capability and channel with stable identity, time, quality, availability and unit. Fence retired generations against new writes. A credential revision need not create a new series. A replacement is not a reconnect; never infer continuity from a name, address or duplicate discovery through another provider.
- **Binding.** An explicit rebind closes one authorized interval and opens another with a new revision. Never silently redirect a stale binding. A viewer may read only the resource and intervals currently authorized by its owner. For rule inputs obtain a scoped recovery grant from Machines or Filament, not graph access or a permission inferred from a series ID.

A switch is a separate command capability. For each explicit outlet command Machines must check current Admin authority, binding revision, exclusive assignment and device ownership. The adapter must verify the current source, switch and exact target before sending. Keep those checks valid through the operation. Refuse stale, ambiguous or unverifiable targets. An acknowledgement is not a fresh state reading; reconcile a lost reply without replaying the command. No reading, timer or reconnect can authorize it.

[Observations](0013-sampled-readings.md#capture-policy) owns measurement series, capture profiles and retention policies. Settings lets an Admin set workshop defaults, assign a reusable profile to multiple devices and override individual device or series settings. Before applying a shared change, show which devices and automations it affects and which overrides remain in force. Binding the same capability to another resource does not create a second series or grant access to unrelated history.

With no provider configured, do not make provider requests. With a bound provider offline, mark its observations unavailable rather than substituting zero. Only the dependent behavior is affected. A rule triggered by a machine job, for example, needs no external sensor. Connecting an optional integration must not require configuring Prism3D's internal event routing.

### Home Assistant connection and device bindings

When Home Assistant provides devices, Host shares one connection per installation for discovery, subscriptions, health checks and reconnects. Compose and Helm use local sign-in and need no Core connection. In a Home Assistant App, verified [Supervisor ingress](0004-oidc-sign-in.md#home-assistant-apps) supplies human identity even when all devices use direct providers. For Core access use the [Supervisor proxy](https://developers.home-assistant.io/docs/apps/communication/) without asking for a URL or token. Never persist the Supervisor credential or expose it to the browser. A Core outage never changes sign-in policy; failed ingress never falls back to local sign-in.

Under the [Host source contract](../development/module-contracts.md#host-source-configuration-v1), changing the Home Assistant address creates a new source ID, even on switching back. Rotating a token at the same address preserves that ID but changes the revision. Reject stale discovery and old readings in either case. Standalone Filament uses the same checks without Machines.

Reuse the same settings sections in each host, preserving browser, profile and installation scope. General includes connection status and personal appearance; Filament includes inventory preferences, invoice model, API clients and Spoolman access as permitted. Keep individual bindings with the relevant device or place. Omit sections that do not apply rather than maintaining a second settings implementation.

### Consequences

- Good, because adding a service adds a section instead of a new settings application.
- Good, because the service that saw the job chooses the alert without handling delivery credentials.
- Bad, because the settings screen depends on more than one API.
- Bad, because a secret used by a service lives in that service's store.

### Confirmation

Review rejects a settings process, a notify process, and a deployment value such as the database URL edited as a workshop setting.

Test the device contract without Home Assistant. Run the same recorded readings and outages through a provider stand-in and the Home Assistant adapter with fixtures. Require the same dryer history and verify that a read-only meter cannot offer a power command. Test ingress identity separately; a failed sensor provider must never relax access checks.

## Pros and Cons of the Options

### One settings service that stores every key

- Good, because one store would back the whole screen.
- Bad, because every service would read a shared key space, including secrets it does not use.

### Each service stores the configuration it acts on, and one screen edits those APIs

- Good, because the printer service can request delivery without reading the ntfy token.
- Bad, because the screen assembles itself from several APIs.

### Deployment files as the only configuration, with no settings screen

- Good, because the operator would change a file and restart.
- Bad, because a signed-in person could not add a provider.

## More Information

[ADR 0004](0004-oidc-sign-in.md) records the identity providers. [ADR 0010](0010-running-services.md) records the processes.

## Amendments

Append only. Do not edit the sections above. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

~~None.~~

> The printer service stores notification providers and templates, the Home Assistant connection, plugs, and printer sensors. ntfy takes a server, a topic, and an optional token. Home Assistant takes the workshop URL and token, and may name a notify service. The filament service stores drying defaults, place sensors, and the catalog snapshot settings.

~~The printer service stores notification providers and templates, the Home Assistant connection, plugs, and printer sensors. ntfy takes a server, a topic, and an optional token. Home Assistant takes the workshop URL and token, and may name a notify service. The filament service stores drying defaults, place sensors, and the catalog snapshot settings.~~

The [device provider rule](#device-providers) separates Host's shared connection from each service's bindings. The same split applies to [notification delivery](#notification-delivery): Machines keeps printer alert policy and templates, not shared destination credentials.

> The database, the identity providers, and object storage are deployment configuration.
>
> Helm and Compose hold the database, object storage, OpenTelemetry, and the identity providers ([ADR 0004](0004-oidc-sign-in.md)). The app stores no passwords.

~~The database, the identity providers, and object storage are deployment configuration.~~

~~Helm and Compose hold the database, object storage, OpenTelemetry, and the identity providers ([ADR 0004](0004-oidc-sign-in.md)). The app stores no passwords.~~

The current alpha provisions a bundled bucket and stores connections in Projects. The [managed storage rule](#managed-storage) moves connection management to Storage while preserving credential protection and the [workshop administration boundary](../development/workshop-permissions.md).

> Settings can connect an existing S3-compatible bucket for the whole workshop.

~~Settings can connect an existing S3-compatible bucket for the whole workshop.~~

Settings edits [multiple workshop storage locations](0029-managed-storage.md#locations-and-access) through Storage and the [default for new projects](0023-project-app.md#multiple-storage-locations) through Projects. A location must pass an access check before use. Changing the default neither moves existing projects nor changes who may read them.

### Saved stores

Host owns one [Stores directory](https://github.com/prism3d-app/prism3d/issues/1616)
per installation. Full Workshop shares it across Printers and Filament.
Standalone Printers and standalone Filament each serve the same Settings →
General workflow from their own Host database without installing the peer app.
Any signed-in profile may read it; only Admins may add, edit or archive entries.
Homepages are optional HTTP(S) references and are never contacted to save an
entry. The directory has no inventory foreign keys, and archiving does not
rewrite existing seller text or purchase records.
