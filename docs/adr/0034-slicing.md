# Slice in the browser by default, with optional native server jobs

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-29

## Context and Problem Statement

How does a person turn a model into a file a printer can run, without leaving Prism3D? Where does the slicing run, which slicer does it, and whose settings does it use?

## Decision Drivers

- A workshop has printers from several makers. No one slicer supports them all.
- People trust the default profiles that come with their slicer, and most use them unchanged.
- Most downloads are 3MF files that already have plates and settings. A part from CAD or an STL has neither.
- One project may need parts from several printers.
- A person can prepare a private model on their device. A browser may run out of memory on a large plate.
- Workspace by Prism3D includes Slicer and may run with no printers and no filament inventory.
- Slicing never starts a print ([ADR 0009](0009-sliced-file-event.md)).

## Considered Options

For where slicing runs:

- In the browser by default, with optional native server jobs
- On the server only
- In the browser only

For the browser engine:

- An engine written from scratch, informed by the existing ones
- An existing engine compiled to WebAssembly

For settings:

- Each slicer uses its own profiles
- One Prism3D profile, translated for every slicer

## Decision Outcome

Chosen options: **slice in the browser by default**, using **existing engines compiled to WebAssembly** and **each slicer's own profiles**. This keeps a device file local without making people recreate their printer setup. Offer a native server job only when the person asks for one.

**Beta Ready requires browser packages for stock OrcaSlicer, Bambu Studio, PrusaSlicer, [Snapmaker Orca](https://github.com/prism3d-app/prism3d-slicer/issues/28) and [ELEGOO Slicer](https://github.com/prism3d-app/prism3d-slicer/issues/30).** These are qualification targets, not a list of available builds. A native executable does not qualify its browser counterpart. The [experimental Rust engine](https://github.com/prism3d-app/prism3d/issues/1584) and its tests live separately. Its development is deferred until after beta. No Prism3D build or test requires access to that repository.

### The app

Slicer is its own app ([ADR 0010](0010-running-services.md#the-apps)), in [Workspace by Prism3D and the full Prism3D](0006-helm-and-compose.md#product-and-distribution-are-separate-choices). It needs Projects for files. Printers and Filament are optional. When a printer is connected, use what it reports, such as its nozzle, instead of asking for it.

Slicer is not offered at phone screen size. Support for slicing under Home Assistant is undecided. It does not constrain the engine choice or change [deployment policy](0006-helm-and-compose.md).

### The plate editor

Use one Prism3D plate editor and one toolpath preview in both shells, for every engine and execution location. Both run in the browser. The editor aims to match desktop slicers, including painting, modifiers, variable layer height, 3D text and cutting. A person does not need a desktop slicer to prepare a plate. Where no decision or design says otherwise, editing behaves as it does in desktop slicers.

The slicer edits files in Library. Save writes the whole file, with every plate, as a new [revision](0023-project-app.md). Earlier revisions do not change. A single part, such as an STL, a STEP or a CAD design, is saved as a new 3MF in the same project. The 3MF records the exact revision it was made from.

A file opened from the person's device is copied into the browser. Save adds that copy to Library, in a project the person chooses or names. There is no link to the file on the device. Unsaved work in the browser is deleted 24 hours after the last change. The only upload before Save is when the person explicitly chooses server slicing. Explain before upload that this sends the selected plates with their edits and settings, not a Library save. The private server copies and unsaved results expire 24 hours after the job ends. This never expires a live job, Library revision or Library draft.

When the editor cannot preserve something in a 3MF, list it on opening and name it again before Save removes it from the new revision. When only the chosen engine cannot use something, say so and keep it in the file. Offer a tool only for engines where a test shows its result in the toolpath.

### One snapshot per plate

Slicer plans the work, not the engine. Assign a target printer, nozzle, engine and native profiles to each whole plate. Two plates in one session can use different printers and engines. Send each engine only the plates assigned to it, one at a time. This needs neither a custom engine nor a server that splits projects.

Freeze a [neutral snapshot](0037-slicing-sdk.md#the-plate-contract) for each invocation. Keep geometry, placement, paint, modifiers and material assignments independent of the engine. Preserve engine-specific settings under their own engine identities, including overrides at object and part level. Switching engines must not overwrite them. Pass only the selected engine's validated settings to its adapter.

Bind each result to its source, plate, prepared input digest, target, effective settings, engine build and profile versions. An edit makes that plate's old result stale, not its siblings'. A late result cannot replace a newer edit. Cancellation or failure discards partial output, not successful siblings.

### Which slicer starts

In Settings, each person chooses which browser engines appear as choices in Slicer. Remember the enabled distributions by stable ID, separately from the preferred engine for each printer. People can enable several or none. Enabling an engine does not install it, grant access, select a version for an existing project or enable a server executor.

Only offer enabled engines that the host allows and that have a qualified build for the browser, printer and nozzle. If none are usable, keep editing available, explain why and link to Settings. A disabled preference or saved recipe does not turn an engine back on. Let the person explicitly re-enable it where allowed or choose another compatible engine.

For a new plate, use the per-printer preference shown in Settings, independently of execution location. The initial preferences are Bambu Studio for Bambu Lab printers, PrusaSlicer for Prusa printers and stock OrcaSlicer for all others. The person can switch to any enabled engine qualified for the target. If the preference is unavailable, explain why rather than switching automatically. A choice for one job does not change the preference.

A printer can have several qualified engines. For example, stock OrcaSlicer with a Snapmaker U1 preset and [Snapmaker Orca](https://github.com/Snapmaker/OrcaSlicer) are distinct choices, not two names for the same build. A manufacturer preset alone does not add an engine. Show the distribution, version and compatible profiles separately from the printer and execution location.

Reopen a saved Prism3D plate with its [exact recipe](0037-slicing-sdk.md#what-a-version-identifies), not today's preference. If the pinned build or catalog is missing, incompatible or revoked, retain the editable plate and identify what is unavailable. An explicit switch revalidates settings and makes a new recipe; it does not overwrite the original. A foreign 3MF's generator string is a hint, never authority to install or run a package.

Use that engine's native machine, process and filament profiles in either location. Do not translate through a common Prism3D profile. Slicer renders controls from declarative setting definitions and capabilities for the selected build, target and profiles. For example, the engine declares the allowed layer heights for a nozzle; Prism3D draws the control. Show unsupported values and conflicts before slicing; never silently substitute defaults.

A 3MF made in another slicer opens as it would in a desktop slicer. It starts with the preferred slicer, uses the settings that slicer supports and lists the rest. When the file says which slicer made it, and that slicer supports the printer, offer to switch.

### Slicing in the browser

Use the headless [Prism3D Slicer](https://github.com/prism3d-app/prism3d-slicer) SDK for engine operations. Keep the plate editor, toolpath display, profile controls, consent and result handling here. Test the SDK independently with fixtures and test the real integration through this app, not a second slicer UI.

Use lightweight trusted metadata for startup, Settings and the engine picker. Listing or enabling engines must not load their modules, full profile catalogs or workers. When an operation first needs an engine, recheck access and compatibility, verify the selected [package](0036-extension-store.md) and load only that build and the required profile data in an isolated worker. How packages reach the host is a separate, deferred decision.

Use the [public slicing SDK](0037-slicing-sdk.md) to check support, run the slice, report progress, cancel and return the file for preview or download. Keep the editable model in its [own session](0008-frontend-composition.md#one-worker-per-open-model-session).

An unsupported target, missing package, resource limit or failed slice never sends a model or settings to the server. Explain the problem. If a qualified native option exists, offer it as a separate action, not an automatic retry.

### Slicing on the server

Only slicing moves to the server. Check availability before upload. A server job takes selected plates for one printer and engine. Show the target, build, data to be sent and retention period before the person starts it. Slicer's backend module owns [private jobs](../development/slicer-jobs.md) and their database. Only the submitter can retrieve or save the results after a fresh access check.

Operators can enable approved native engines independently or disable server slicing altogether through Compose or Helm. A built-in adapter runs a pinned command-line executable, never a Store extension. Verify the input, build, target and native profiles. Do not accept paths, command lines, scripts or executable hooks from a file or caller. Give the child no network, credentials or inherited application connections.

Server slicing requires Linux 6.2 or newer, with Landlock ABI 3 or later enabled.
Earlier versions cannot restrict truncating files separately from opening them
for writing. Also require syscall filtering, private, size-limited scratch
space, cgroup v2 memory accounting and [enforced resource limits](../development/slicer-jobs.md#isolating-a-command-line-tool).
Check the running system, not the distribution name. If a requirement is
missing, explain which one and leave only server slicing unavailable.
Never require privileged mode, access to a container engine or a weaker host policy.

Linux amd64 is the baseline for optional native executors. A browser
target does not require a corresponding server executor. On Apple Silicon, qualify
each engine separately in a native Linux ARM64 container or VM. An engine
with no qualified native build is unavailable on that platform; do not
emulate it or choose another engine automatically. Raspberry Pi is not a
supported server-slicing target.

### Saving a sliced file

Projects checks source access and destination write access on Save. Treat a browser result as an untrusted upload even if its package was signed. Bound and validate the file, compute its digest on the server and keep its claimed recipe distinct from verified provenance. Only a server job can supply a verified server recipe and result: resolve the authorized job and plate, then recheck the stored bytes against the recorded length and digest. Never promote client bytes or metadata on the strength of a matching job ID.

Neither provenance nor validation proves printer safety. Saving through [Projects](0023-project-app.md#standalone-artifacts-and-print-retention) neither queues nor starts a print. Only [Production's confirmed handoff](0009-sliced-file-event.md#dispatch-requires-confirmation) can request dispatch.

### Plugins

An engine package slices a complete plate. Replacing an algorithm inside an engine, for example to mix colors, is a separate post-beta decision. Do not require replaceable steps in the upstream engines. If added, isolate each step behind versioned inputs and outputs and give it only the data it needs.

Record the extensions and exact versions used by a saved plate and slice. A plate with a missing extension still opens and says what is missing. Do not silently substitute another version.

### Consequences

- Good, because a person can use familiar profiles without uploading a model or installing a desktop slicer.
- Good, because one editor can plan plates for different printers and preview either executor's results.
- Bad, because each browser build needs its own performance and compatibility evidence.
- Bad, because a custom profile has to be made for each slicer that needs it.
- Bad, because the existing slicers store painting and modifiers differently, so each tool is tested with each slicer.
- Bad, because an existing slicer may not run on every kind of server.

### Confirmation

- In both shells, move a part in the editor and find it in the new position in the sliced toolpath, with the earlier revision unchanged.
- Slice for a printer other than the one saved in the 3MF and check the output is for the chosen printer.
- Edit two plates, slice for two printers with different engines and find both edits in one saved revision. Change one plate during a slice and verify only its result becomes stale.
- Open a device file and check that nothing is uploaded before Save unless the person explicitly chooses server slicing. Check the browser's 24 hours from the last edit separately from the server's 24 hours from the end of the job.
- Save a 3MF with a feature the editor cannot preserve and check that the person is told before it is removed.
- Open a 3MF made in another slicer. Check that Slicer lists the settings that do not carry over and offers to switch.
- Slice with no connected printer and no filament inventory.
- In both shells, enable two engines and verify neither loads until first use. Use one and verify the other stays unloaded. Switch accounts, disable the preferred engine and reopen a disabled pin offline. Check that no preference leaks, no engine starts automatically and the plate remains editable.
- Verify no upload or silent engine change on unsupported input, missing build, cancellation or browser failure. Explicit server slicing sends only the selected plates and settings.
- Switch engines and back, save and reopen. Check native profile choices, overrides, paint and unsupported settings survive and the controls follow the selected capabilities.
- Require [differential tests](0037-slicing-sdk.md#confirmation) for each advertised browser engine and target without a printer. A package that loads but produces no usable toolpath does not qualify.
- Keep the native launcher and isolation tests and [both offline OrcaSlicer proofs](../development/orca-server-slicer.md#proof-before-enablement), including the Projects path. Exercise refusal without isolation, malformed input, limits, cancellation, cleanup and recovery. Library and browser slicing must work without a native executor.
- Try to save a forged browser recipe as a server result, another person's job and a corrupt stored result. None may produce a verified revision. Check an authorized save retains the exact source and result.
- Open a plate whose extension is missing. If algorithm extensions are introduced, replace a step and check its effect in the toolpath.
- Review rejects a slicer that connects to a printer, a plugin on the server, a setting dropped without a message, a second plate editor, and a slice that starts a print.

## Pros and Cons of the Options

### In the browser by default, with optional native server jobs

- Good, because a large job can outlive a tab when the person chooses to send it to the server.
- Bad, because there are two paths to test.

### On the server only

- Good, because a large plate does not have to fit in browser memory.
- Bad, because every device file must be uploaded and every installation needs an isolated executor.

### In the browser only

- Good, because it costs the server nothing.
- Bad, because a plate beyond that browser's memory budget cannot run elsewhere in Prism3D.

### An engine written from scratch

- Good, because its settings and behavior are ours, and it is not limited to the printers one slicer supports.
- Good, because Rust is the server's language, so one set of tools and reviews covers both.
- Bad, because supports, seams and multi-material printing took the existing slicers years, and their C++ geometry code is not there to build on.

### An existing engine compiled to WebAssembly

- Good, because we can reuse upstream algorithms and profiles instead of recreating them.
- Bad, because each upstream engine needs a browser port and separate qualification.

### Each slicer uses its own profiles

- Good, because the slicer gets exactly the settings its profiles were tuned with.
- Bad, because one custom profile does not work everywhere.

### One Prism3D profile, translated for every slicer

- Good, because a setup is made once.
- Bad, because settings have different meanings across engines and a translation error changes a print.

## More Information

[ADR 0008](0008-frontend-composition.md) covers the worker and shared elements. [ADR 0036](0036-extension-store.md) governs package approval and execution. [ADR 0037](0037-slicing-sdk.md) defines what a slicing engine must accept and return.

The [Slicer app](https://github.com/prism3d-app/prism3d/issues/1128) consumes the [headless platform](https://github.com/prism3d-app/prism3d-slicer/issues/4) through the public SDK. Its [browser integration](https://github.com/prism3d-app/prism3d/issues/1174) must be exercised with the real packages for [Beta acceptance](https://github.com/prism3d-app/prism3d-slicer/issues/5). The [OrcaSlicer browser trial](https://github.com/prism3d-app/prism3d-slicer/issues/14) demonstrated local slicing but did not qualify the build against the [stock U1 reference](../development/orca-u1-qualification.md). It did not test the manufacturer's fork.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
