# Compose each release from Rust modules in one application process

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-06

## Context and Problem Statement

How can Printers, Filament and Projects each work alone and together without requiring a network of services? How does one module learn what changed in another when they no longer share a database?

Today the bundle runs `prism3d`, `filament-service` and `project-service` separately. The first program mixes sign-in, printer sessions and the production queue. Splitting those responsibilities does not require adding more processes.

## Decision Drivers

- One owner must hold each physical machine's connection.
- One writer must account for spool movements, usage and drying.
- Modules must be independently buildable and testable, with published contracts.
- Home Assistant, Compose and Helm should use the same application architecture. A fresh install should not require a broker or database server.
- A restart must not turn a missed notification into a duplicate inventory deduction or a second physical start.

## Considered Options

- A modular monolith: one application executable per release, with explicit module registration.
- One independently deployed service per domain, communicating over the network.
- One program with shared tables and direct calls into other domains' internals.

For events between modules:

- Native Rust notifications with catch-up through the owner's contract.
- HTTP change streams or HTTP delivery from an outbox.
- A message broker: MQTT or managed NATS with JetStream.

## Decision Outcome

Use a **modular monolith**. Each [release](0006-helm-and-compose.md#product-and-distribution-are-separate-choices) runs one Prism3D application process. Its entry point links independently compiled Rust library crates and registers the selected modules at startup. It supplies each module its own database and the contracts it can use, not the other modules' implementations. No module needs a loopback HTTP server, a message broker or a plugin loader. [Plugins](0003-compile-time-crates.md#plugins) from our own store run in the browser, not in this process.

This is the initial deployment model, not a ban on future network adapters. A future adapter must preserve the same authorization, failure and recovery rules. Do not implement a second transport just in case.

### The rule

- A **backend module** owns a domain, its state and its operations. “Service” in these records describes that responsibility, not a requirement for a separate executable.
- A **frontend app** owns screens, elements and a build. It runs under a bare test host without the release shell ([ADR 0008](0008-frontend-composition.md)). It need not have a backend of its own.
- A **release** selects the modules and apps to ship with the host. Its composition is known at deployment. Separately installed releases do not discover or join one another automatically.

### The apps

| App | Standalone release | Holds | Other domains needed |
|---|---|---|---|
| Printers | Yes | Monitoring, control, cameras, history | None |
| Filament | Yes | Spools, places, drying, catalog | None |
| Projects | Yes | Files, revisions, provenance, discovery and import | None |
| CAD | With Projects | Design editor and its agent | Projects |
| Slicer | With Projects | Plate preparation and slicing | Projects; Machines and Filament optional |
| Production | No | Queue and dispatch across printers | Projects and Machines; Filament optional |
| Automations | No separate release | Rule editor, safe preview and execution history | Only capabilities used by a rule |
| Settings | Included in every release | Common and contributed settings screens | Only the sections that apply |

For example, Filament by Prism3D registers the host, Storage, Observations, Filament and Automations. It starts no machine sessions or production workers. The full bundle registers Storage and Observations once each for all apps. An omitted module has no routes, subscriptions or database to initialize. A configured module that fails is unavailable, not absent: report the failure and do not silently change the release or bypass a required check.

### The host

The host supplies sign-in, profiles, grants, shared configuration and the shell. It holds no printer state. Each module owns the configuration it acts on; Settings edits that configuration but does not store it ([ADR 0011](0011-settings.md)). [#566](https://github.com/prism3d-app/prism3d/issues/566) separates the host from Machines as code and data, not as a second process.

### The services

- **Machines** owns connections, status, controls, cameras, observed jobs and history. It monitors prints started by desktop slicers without Production. Only Machines communicates with the equipment ([ADR 0001](0001-runtime-baseline.md)).
- **[Observations](0013-sampled-readings.md)** owns the workshop's measurement series, quality, gaps, sampling and retention. Machines owns job history and live machine state, not a second store of readings. Other modules query the same series through the Observations contract.
- **[Storage](0029-managed-storage.md)** manages file and object locations, credentials, capacity and physical cleanup. Each domain still controls access to its records and decides when to release its content.
- **Filament** alone writes places, spools and drying entries. It applies machine observations when available, but does not need Machines for inventory ([ADR 0015](0015-filament-service-process.md), [ADR 0022](0022-filament-product.md)).
- **Projects** owns the Library, files, revisions, standalone artifacts, access checks, locks and connectors ([ADR 0023](0023-project-app.md), [ADR 0024](0024-model-connectors.md)). [#568](https://github.com/prism3d-app/prism3d/issues/568) removes plate preparation.
- **Slicer** owns slicing profiles and server slicing jobs ([ADR 0034](0034-slicing.md)). It takes files from Projects and saves results there. [#1128](https://github.com/prism3d-app/prism3d/issues/1128) defines the module.
- **CAD** has no backend module. It models in the browser, Projects stores its files and conversations, and the host runs its model requests ([ADR 0033](0033-browser-cad.md)).
- **Production** owns plate requests, queue reservations and confirmed dispatch instructions. It takes files from Projects, uses Filament for spool matching when present and requests execution from Machines. [#569](https://github.com/prism3d-app/prism3d/issues/569) gathers this code into a library crate under `apps/production/service/` in the full release. It owns no machine connection.

### Machines and capabilities

**Machines** is the internal equipment domain. **Printers** is the app, and **Printers by Prism3D** is the standalone product. These are not separate data owners. Existing printer IDs, API paths and product names stay valid.

One physical machine has one identity, one session owner and one availability state. A manufacturing process is a capability of that machine, not a second machine. A protocol integration tells us how to communicate with it, not which tools are installed or ready. A model's advertised capabilities alone never authorize an operation.

Production schedules work against the physical machine and the capability a job needs. The machine must be available and that capability ready at dispatch. For example, if a future machine could both print and cut, reserving it for a print would also prevent a conflicting cutting job. Changing tools would not create a second queue slot or split its history.

FDM printing is the only process in scope. Keep machine availability and job outcomes distinct from FDM details such as layer progress, AMS occupancy and filament consumption. A consumer of job completion should not need to understand filament. This boundary requires neither another manufacturing process nor a plugin system in the server.

### Storage and events

The host, Storage, Observations, Machines, Filament, Projects, Slicer, Production and Automations each own a database and a [published contract](0021-public-filament-api.md). Settings owns no database. Each owner defaults to SQLite and can opt into Postgres independently. Sharing a process does not permit sharing a schema, database connection, transaction, query, migration or foreign key. Store external IDs and handle missing records after a restore ([ADR 0007](0007-schema-migrations.md)).

Machines owns both the printer maintenance log and Parts & supplies. Recording
explicit stock use on a completion writes the item name, unit and whether a unit
was deducted in the same transaction as the inventory movement. Removing the
completion reverses only a deduction it actually made. No printer command or
cross-owner write is involved.

The read-only [filament catalog](0018-published-filament-catalog.md) is not an app database. Managed file bytes are separate from the domain records that reference them. A standalone release can use Storage without installing Projects.

### Events between apps

Use **native Rust routing in process**. The release wires typed calls and bounded subscriptions at startup. The router has no database, journal or replay. Neither a bundled broker nor a user-configured one is part of the internal event path. MQTT remains a [device integration](0011-settings.md#device-providers).

Publish notices only after commit. A crash can prevent publication, and a slow subscriber must not block a machine session. Signal lag so the subscriber knows to refresh. The contract distinguishes:

| Interaction | Example | Rule |
|---|---|---|
| Current state | Machine readiness, current AMS contents | Best-effort notice. Read the latest state from the owner; intermediate display updates may be skipped. |
| Recorded facts | Spool occupancy changes, usage corrections, drying intervals, a recorded print | Read retained changes at least once through the owner's contract. Apply each revision idempotently. The notice only prompts the read. |
| Commands | Production requesting a confirmed start | Direct, authorized call to the owner. Never queue or replay a physical start. Resolve an uncertain outcome by reading status. |

For example, Machines commits a usage observation and signals that usage changed. Filament reads the observation through the Machines contract. If the process stops before the signal, Filament must still be able to find the observation after restart. A current slot reading cannot establish which spool occupied it during an earlier job.

The browser uses [Server-Sent Events](0020-server-data-and-change-stream.md) over HTTP. A backend module does not subscribe to the browser's stream, call its own HTTP endpoints or use another module's Postgres `NOTIFY` channel.

#### Built-in automations

Prism3D runs its own automations without an open browser, Home Assistant or a rule in another system. The user selects a [device capability](0011-settings.md#device-providers) and configures the behavior, not a broker, topics, streams or background workers. A Home Assistant App still uses Supervisor ingress for access; that does not select the source of every sensor reading.

For example, [automatic drying](0028-drying-sessions.md) belongs to Filament. The integration reports power in watts, observation time, source and binding identity, and periods of unavailability. Filament decides whether sustained readings indicate a session, which spools participated and whether the result needs review. A direct Tasmota meter and a Home Assistant meter must produce the same history from equivalent observations.

Preserve the existing [dryer recovery behavior](../development/README.md#home-assistant) when separating the stores. Observations commits the [detector inputs](0013-sampled-readings.md#inputs-to-automations), including outages, before notifying Filament. Filament commits its cursor, detector progress and resulting history together so a restart cannot duplicate a session. A new reading after a disconnect does not prove the dryer ran continuously. If continuity cannot be established, report the gap. Recording a session never authorizes a power command.

#### User-defined automations

**Automations owns workshop rules and runs them in process.** Register one `apps/automations/service/` library alongside its [Lit app](0008-frontend-composition.md) in the [selected releases](0006-helm-and-compose.md#product-and-distribution-are-separate-choices). A browser edits and inspects rules, never schedules them. Putting rules in the triggering domain would split one run across several stores; putting them in Host would make sign-in responsible for execution.

In [Milestone 1](https://github.com/prism3d-app/prism3d/issues/585), a rule has a trigger, optional conditions and one action: notify a [configured destination](0011-settings.md#notification-delivery). A machine job comes from Machines, a completed drying session from Filament, and a bound reading from Observations. A drying rule consumes the session, not a second interpretation of watts. Manual entries, assisted timers, automatic detection and spool history stay in Filament. No scripts, arbitrary addresses, outlet commands, dryer operation or print starts are rule actions.

**Authority.** Follow [workshop permissions](../development/workshop-permissions.md). An Admin manages, previews and enables shared rules. Record the enabling profile and grant revision with the rule revision, never a session or proof. A worker uses a scoped background grant. Host must verify the enabling grant is still current and each owner must authorize the exact resource, binding or destination. Before sending, check that the same rule revision is still enabled and order the final checks against revocation and reconfiguration. If any check fails or cannot be verified, stop only the affected rule. Never transfer authority to a replacement profile or target.

**Scheduling and recovery.** Follow the [recovery rules for recorded facts](#when-an-app-is-absent-or-restored). Start each rule revision when enabled, not at the beginning of retained history. In one Automations transaction record the input identity and revision, cursor, condition progress, pending deadline and any run or action intent. A duplicate cannot create another run. A correction updates the evidence without repeating a completed action.

For “above 50 W for five minutes”, persist when qualifying evidence began and when to check again. On startup and at the deadline, catch up before evaluating. Elapsed time alone never establishes continuity. Require fresh, ordered [inputs](0013-sampled-readings.md#inputs-to-automations) covering the interval. An outage breaks it; disabled or insufficient capture makes the condition unavailable. Do not turn capture on, backfill the gap or use graph averages. Disabling or revising the rule invalidates its outstanding timers. Bound concurrent work and retries; action results do not trigger more rules.

**History and preview.** Save the rule revision, trigger evidence, condition results, times and the reason for each skip, failure or uncertain outcome. Track the [delivery result](0011-settings.md#notification-delivery) separately from the decision to notify. Check current Admin and resource access before disclosing history or preview evidence. Redact secrets and private payloads. Preview uses the same evaluator without advancing a cursor, recording a run, arming a timer or sending anything.

**External recovery.** Include Automations exactly once in the [coordinated snapshot](0006-helm-and-compose.md#snapshots-for-external-backup-tools) wherever installed, even with no rules. Export its database, schema and owner versions and exact managed references at the common recovery point. [Snapshots v1](../development/snapshots-v1.md) cannot name this owner. Publish a new contract version before registration; do not extend the frozen enum, disguise it as Host or declare an incomplete set ready. After restore, reconcile timelines, input coverage, permissions and delivery receipts before resuming. Hold uncertain actions for review: a restored database cannot prove that a later external send never happened.

For product review: how long should detailed run evidence remain visible, and should Users ever see a resource-scoped subset? Until decided, keep history bounded and Admin-only. Pruning display history must not erase outstanding actions or the evidence needed to suppress duplicates.

#### When an app is absent or restored

Printers by Prism3D records jobs even though Filament is not part of that release. It does not maintain a delivery queue for hypothetical future installations. Importing history from another release is a separate product question.

If a registered receiver is down, the producer continues recording facts within its retention limits. Report the receiver as unavailable. It catches up when it returns; no in-memory queue has to survive the outage.

- Subscribe before taking the initial snapshot. Reconcile by revision at startup, on a missed notice and periodically, so a lost wake-up cannot leave state stale indefinitely.
- Reuse the producer's committed domain records when they preserve all required facts. Otherwise, write an outbox entry in the same local transaction. Expose changes through a versioned read contract with stable event IDs, source identity, history generation and a cursor that cannot skip a late commit. A Postgres sequence alone does not establish commit order. #535 defines each contract's recovery window. It must retain pending consumer facts within that window and surface an expired or invalid cursor; do not promise an unbounded backlog for an absent optional module.
- Machines owns job identity, measured usage and the observed printer position. Filament owns the mapping from recorded occupancy to spools, its corrections and inventory ledger. Never infer historical occupancy from the current slot. If mapping a job is ambiguous, keep its usage unassigned for review. #537 and #535 define the operations and revisions.
- Commit the local business result, deduplication state and cursor in one receiver transaction. Ignore duplicate or stale revisions. If a 40 g charge moves to a 500 g replacement and is then corrected to 60 g, Filament deducts only the additional 20 g. Replaying either revision must leave 440 g. Preserve the historical occupancy needed to attribute usage and drying ([ADR 0019](0019-physical-places.md)).
- Resume from the last committed cursor. Never advance past a gap. Each contract must specify its retention limits and recovery path for an expired cursor, changed history after restore or unsupported record version. Rebuild from the owner when possible; otherwise flag the gap for review. A current slot reading cannot reconstruct past occupancy.
- Recover an interrupted command by checking status, not by sending it again. A possible start remains uncertain until reconciled. Preserve reservations and protected files through that uncertainty ([ADR 0009](0009-sliced-file-event.md#dispatch-requires-confirmation)).

#### What #535, #537 and #569 implement

The [contracts](https://github.com/prism3d-app/prism3d/issues/535) must cover more than existing notifications:

- Filament currently updates `job_events.spool_id` when replacing a spool. Filament owns the corrected mapping and adjustment; Machines owns the source job and usage observation. #535 defines the contract and #537 implements this boundary.
- Recent prints, usage and place names currently join printer tables. Use contract reads or a local projection with explicit freshness rules.
- Device bindings must match the authoritative provider source and generation when saved. A change notification cannot substitute for [conditional validation](0011-settings.md#device-providers); #589 and #590 cover that contract.
- Production owns queue reservations and confirmed dispatch instructions. Machines owns single-use authorization, the pre-wire attempt marker and observed outcome. #535 defines the calls; #569 implements Production. A transaction cannot span those databases. Cancellation, revocation or reconfiguration racing the final check must fail closed before a start; after the marker, reconcile status without retrying the physical command.

### Consequences

- A release needs one application entry point and no internal network or broker setup. A module can be built and tested with contract stand-ins.
- Modules share a failure and upgrade boundary. A process restart interrupts printer sessions too. Long-running preparation work must not block machine control.
- Rust crate boundaries prevent accidental coupling, not hostile code. Do not load plugins or other extensions into the process.
- Separate databases still require reconciliation. Process-local events alone do not guarantee delivery.

### Confirmation

- Build each module against its declared contracts without the other implementations. Test each release's registration, including missing required dependencies and omitted optional modules.
- Reject direct cross-module imports of implementations, cross-database access, a second machine-session owner, or any default release requiring an internal broker or loopback network calls.
- Exercise rollback, interruption after commit, duplicate and corrected usage, restore gaps and uncertain starts. Use disposable fixtures, not a live machine. Prove that reconnecting cannot start a job.
- With the browser closed, restart during a sustained condition and lose a wake-up. Verify one run and one notification to a fake destination with continuous evidence, no send across a gap or revocation, and no second send after a lost reply. Check the stored history on both database engines.

## Pros and Cons of the Options

### One application process with explicitly registered modules

The same crates serve standalone and bundled releases. A shared process simplifies deployment but means a fault or upgrade can affect all included modules.

### Separate services over HTTP

Independent restarts and scaling may justify a network adapter later. Subscribing to another module's HTTP change stream adds connection and authentication handling but cannot recover missed facts on its own. HTTP delivery from an outbox adds destination-specific retries. Inside one process, a reader retrieves committed changes directly through the contract; native notices supply the wake-up.

### One program with shared tables

Local joins are convenient, but migrations and business rules become coupled again. Separate crates without separate data ownership would not solve that problem.

### An event bus such as MQTT

Broker routing and persistent sessions help external subscribers. They still do not make publication atomic with a database write or prevent duplicate inventory deductions. Neither Home Assistant nor the other distributions should require an MQTT installation. An optional bridge could consume the same contracts later.

### Managed NATS and JetStream

Do not bundle NATS for Milestone 1. In the local [#586 comparison](https://github.com/prism3d-app/prism3d/issues/586), both routes recovered the same drying sessions and inventory. When the producer stopped after commit but before publication, JetStream had nothing to deliver. Both routes needed the owner's history and a durable reader checkpoint.

The broker alone used about 23 MiB of idle resident memory on the ARM64 Mac and 17 MiB in a constrained Linux container on that Mac. Neither run establishes Home Assistant-class resource use or persistent-storage performance. [Installed acceptance](https://github.com/prism3d-app/prism3d/issues/478) tracks those checks separately. Supervising, securing, upgrading and restoring a second process adds work without removing the recovery requirements. Revisit JetStream if independently deployed consumers or cross-host workers need durable delivery.

## More Information

[ADR 0003](0003-compile-time-crates.md) records composition and [ADR 0006](0006-helm-and-compose.md) records packaging. [#564](https://github.com/prism3d-app/prism3d/issues/564) tracks the implementation.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
