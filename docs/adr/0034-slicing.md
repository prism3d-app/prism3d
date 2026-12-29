# Slice on the server with existing slicers or in the browser with our own engine

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-27

## Context and Problem Statement

How does a person turn a model into a file a printer can run, without leaving Prism3D? Where does the slicing run, which slicer does it, and whose settings does it use?

## Decision Drivers

- A workshop has printers from several makers. No one slicer supports them all.
- People trust the default profiles that come with their slicer, and most use them unchanged.
- Most downloads are 3MF files that already have plates and settings. A part from CAD or an STL has neither.
- One project may need parts from several printers.
- Workspace by Prism3D includes Slicer and may run with no printers and no filament inventory.
- Slicing never starts a print ([ADR 0009](0009-sliced-file-event.md)).

## Considered Options

For where slicing runs:

- On the server with existing slicers, and in the browser with our own engine
- On the server only
- In the browser only

For the browser engine:

- An engine written from scratch, informed by the existing ones
- An existing engine compiled to WebAssembly

For settings:

- Each server slicer uses its own profiles, and our engine uses Prism3D profiles
- One Prism3D profile, translated for every slicer

## Decision Outcome

Chosen options: slicing **on the server with existing slicers and in the browser with our own engine**, an engine **written from scratch**, and **each server slicer's own profiles**, with Prism3D profiles for our engine.

### The app

Slicer is its own app ([ADR 0010](0010-running-services.md#the-apps)), in [Workspace by Prism3D and the full Prism3D](0006-helm-and-compose.md#product-and-distribution-are-separate-choices). It needs Projects for files. Printers and Filament are optional. When a printer is connected, use what it reports, such as its nozzle, instead of asking for it.

Slicer is not offered at phone screen size.

### The plate editor

Both ways of slicing use one plate editor and one toolpath preview, and both run in the browser. The editor aims to match desktop slicers, including painting, modifiers, variable layer height, 3D text and cutting. A person does not need a desktop slicer to prepare a plate. Where no decision or design says otherwise, editing behaves as it does in desktop slicers.

The slicer edits files in Library. Save writes the whole file, with every plate, as a new [revision](0023-project-app.md). Earlier revisions do not change. A single part, such as an STL, a STEP or a CAD design, is saved as a new 3MF in the same project. The 3MF records the exact revision it was made from.

A file opened from the person's device is copied into the browser. Save adds that copy to Library, in a project the person chooses or names. There is no link to the file on the device. Unsaved work in the browser is deleted 24 hours after the last change. The only upload before Save is when the person explicitly chooses server slicing. Explain before upload that this sends the selected plates with their edits and settings, not a Library save. The private server copies and unsaved results expire 24 hours after the job ends. This never expires a live job, Library revision or Library draft.

When the editor does not support something in a 3MF, list it on opening. Save removes it from the new revision and names it first. When the chosen slicer cannot use something the editor does support, say so and keep it in the file. Offer a tool only for slicers where a test shows its result in the toolpath.

### Which slicer starts

Our browser engine is the default for every printer it supports. For other printers, offer server slicing if an installed engine supports the target. The person explicitly starts a server slice. An unsupported target or a browser slicing failure never sends the plate automatically.

For server slicing, Settings holds a preferred slicer for each printer. It starts as Bambu Studio for Bambu Lab printers, PrusaSlicer for Prusa printers and OrcaSlicer for all others. The person can switch to any enabled slicer that supports the printer. If the preferred slicer is unavailable, explain why rather than switching automatically. A choice for one job does not change the preference.

A 3MF made in another slicer opens as it would in a desktop slicer. It starts with the preferred slicer, uses the settings that slicer supports and lists the rest. When the file says which slicer made it, and that slicer supports the printer, offer to switch.

### Slicing on the server

- **Only the slicing runs on the server.** The browser sends the edited plate and settings, and receives the sliced file.
- **Bambu Studio, OrcaSlicer and PrusaSlicer can coexist.** The server runs them through their command lines. Each engine ships enabled by default where it has been qualified. Operators can disable individual engines or all server slicing through Compose or Helm.
- **The target printer decides which slicer is used**, not the project.
- **One slice is for one printer.** The person picks whole plates from a 3MF, or opens a single part. The server does not split a 3MF up for different printers. Using two printers means slicing twice.
- **Each slicer uses its own profiles.** The person can choose any that fit the printer. Prism3D does not translate settings from one slicer to another.

Slicer's own backend module runs the jobs and keeps their state in its own database. A slicer runs isolated and with limits. It has no printer credentials and no network access.

Server slicing requires Linux 6.2 or newer, with Landlock ABI 3 or later enabled.
Earlier versions cannot restrict truncating files separately from opening them
for writing. Also require syscall filtering and private, size-limited scratch
space. Check the running system, not the distribution name. If a requirement
is missing, explain which one and leave only server slicing unavailable.
Never require privileged mode, access to a container engine or a weaker host policy.

Linux amd64 is the baseline for all three engines. On Apple Silicon, qualify
each engine separately in a native Linux ARM64 container or VM. An engine
with no qualified native build is unavailable on that platform; do not
emulate it or choose another engine automatically. Raspberry Pi is not a
supported server-slicing target.

### Slicing in the browser

- **The engine is our own**, written from scratch in Rust and built as WebAssembly. The same code also builds outside the browser, so tests can compare it with the server slicers. We study how the existing slicers work and what they produce. We do not compile one of them. Keep the notices and credit that any reused code requires.
- **It has its own settings and behavior.** A compatibility layer reads the existing slicers' profiles and 3MF settings, and shows anything it cannot carry over. It is a translation over Prism3D's settings, not a second store, as with [Spoolman](0014-spoolman-compatible-api.md).
- **Starting profiles are ours.** We create them by converting the existing slicers' defaults, then maintain them as Prism3D profiles. A slicer's update does not change them.
- **It can split a project across printers.** Different plates can go to different printers in one session.
- **A printer is offered once automated tests compare our engine's output for it with its server slicer.** This needs no test print. Until then, use server slicing.

A failed browser slice never moves to the server by itself. The person chooses, because that uploads the model.

### Plugins

A [plugin](0003-compile-time-crates.md#plugins) can add a slicer feature or replace a built-in one. Color mixing is an example. A plugin can change steps in our engine, and add tools and settings to the plate editor. The existing slicers on the server do not use plugins.

Build the engine as separate steps with stable inputs and outputs, so a step can be replaced. A plugin runs isolated, with only the data its step needs.

A saved plate and a slice record each plugin and its version. A plate whose plugin is missing still opens and says what is missing.

### Consequences

- Good, because a person can slice for any printer an existing slicer supports before our engine is ready.
- Good, because the server slicers give us results to check our engine against.
- Good, because the editor and preview are built once.
- Good, because the community can add features without changing Prism3D.
- Bad, because we write and maintain a slicing engine.
- Bad, because the steps plugins rely on have to stay stable.
- Bad, because a custom profile has to be made for each slicer that needs it.
- Bad, because the existing slicers store painting and modifiers differently, so each tool is tested with each slicer.
- Bad, because an existing slicer may not run on every kind of server.

### Confirmation

- A test moves a part in the editor and finds it in the new position in the sliced toolpath, with the earlier revision unchanged.
- A test slices for a printer other than the one saved in the 3MF and shows that the output is for the chosen printer.
- A test edits two plates and finds both changes in one saved revision.
- A test opens a file from the device and shows that nothing is uploaded before Save unless the person explicitly chooses server slicing. Check the browser's 24 hours from the last edit separately from the server's 24 hours from the end of the job.
- A test saves a 3MF with an unsupported feature and shows that the person is told before it is removed.
- A test opens a 3MF made in another slicer, shows the settings that do not carry over, and offers to switch.
- A test slices with no printer and no filament inventory.
- A test makes a browser slice fail and shows that no model is uploaded.
- A test converts a profile with a setting we do not support and shows that the person is told.
- A test replaces an engine step with a plugin and finds its result in the toolpath.
- A test opens a plate whose plugin is missing.
- Review rejects a slicer that connects to a printer, a plugin on the server, a setting dropped without a message, a second plate editor, and a slice that starts a print.

## Pros and Cons of the Options

### On the server with existing slicers, and in the browser with our own engine

- Good, because each covers what the other cannot.
- Bad, because there are two paths to test.

### On the server only

- Good, because the existing slicers are proven.
- Bad, because one slice cannot use printers that need different slicers.

### In the browser only

- Good, because it costs the server nothing.
- Bad, because nobody can slice until our engine is ready for their printer.

### An engine written from scratch

- Good, because its settings and behavior are ours, and it is not limited to the printers one slicer supports.
- Good, because Rust is the server's language, so one set of tools and reviews covers both.
- Bad, because supports, seams and multi-material printing took the existing slicers years, and their C++ geometry code is not there to build on.

### An existing engine compiled to WebAssembly

- Good, because it slices well sooner.
- Bad, because it keeps that slicer's settings, behavior and printer support.

### Each server slicer uses its own profiles

- Good, because the slicer gets exactly the settings its profiles were tuned with.
- Bad, because one custom profile does not work everywhere.

### One Prism3D profile, translated for every slicer

- Good, because a setup is made once.
- Bad, because a translation error changes a print, and a server slice is for one printer anyway.

## More Information

[#1128](https://github.com/prism3d-app/prism3d/issues/1128) tracks the work. [ADR 0008](0008-frontend-composition.md) covers the worker and shared elements, and [ADR 0009](0009-sliced-file-event.md) covers how a sliced file becomes a print.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
