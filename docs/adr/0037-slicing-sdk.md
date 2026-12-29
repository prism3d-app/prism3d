# Build browser engines against an independent headless slicing SDK

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-29

## Context and Problem Statement

How can another browser application slice a plate with the same engines as Prism3D without bringing along our editor, workshop services or release process? How do we know a WebAssembly build still behaves like its upstream slicer?

## Decision Drivers

- OrcaSlicer, Snapmaker Orca, ELEGOO Slicer, Bambu Studio and PrusaSlicer share Slic3r ancestry, but their C++ interfaces, profiles and toolpath behavior diverge.
- A browser build, a profile update and an upstream release can change independently.
- A successful compile is not evidence that an engine honors a printer profile or that we can redistribute it.

## Considered Options

- A public plate protocol and SDK in a separate repository, with an adapter per engine
- Publish the SDK from the Prism3D application repository
- Private bindings inside the Prism3D editor
- One C++ interface that all slicers must implement

## Decision Outcome

Chosen option: **a public plate protocol and SDK in [Prism3D Slicer](https://github.com/prism3d-app/prism3d-slicer), with an adapter per engine**. Keep the contract, browser client, Slic3r adapter SDK, build recipes, native comparison fixtures and documentation together. Test the public SDK through its documented entry points. Prism3D is a consumer, not a runtime dependency.

Keep executable examples and a headless browser test, not a separate playground. Exercise a pinned engine, native profiles, a local fixture, progress, diagnostics, download and cancellation without the Prism3D shell, Lit elements, account, server API, Extension Store service or printer. Inside Prism3D the [Extension Store](0036-extension-store.md) still controls which packages may run. A public SDK is not permission to sideload an engine.

Prism3D owns the editable document, UI, preview rendering, job authorization, Library and Production. It pins reviewed SDK and engine artifacts by immutable identity. Before switching inputs, compare standalone outputs with the [recorded evidence](../development/orca-u1-comparison.md) and run the application’s import, preview and download tests on those exact artifacts. Neither repository requires a checkout of the other. The [existing proof](../development/orca-browser-proof.md) is an experiment, not a production package.

### The plate contract

Define a versioned, language-independent protocol with bounded, validated messages and binary payloads. Neither the editor's mutable objects nor pointers into a slicer's memory cross it.

- **Describe.** Report engine identity, supported targets and nozzles, input features, output formats, resource requirements and native profile compatibility. Describe settings as data: stable native keys, types, units, ranges or choices, defaults, dependencies and scope. The host draws the controls. Ship no vendor UI.
- **Prepare.** Take one immutable, engine-neutral plate snapshot with stable identities, units, geometry, transforms, modifiers, paint, layer changes, material mapping and target. Keep engine-specific settings in namespaced data, not a lowest-common-denominator profile. Resolve the selected engine's machine, process and filament profiles, inheritance and overrides. Return unsupported features and invalid combinations explicitly. Never execute scripts or treat settings as host paths or commands.
- **Slice.** Identify the invocation, report progress and structured diagnostics, and support cancellation. Return a complete, bounded file in a declared format (G-code, binary G-code or sliced 3MF), its length and digest, recipe and any known time and material estimates. Reject partial, stale or invalid replies. A failure identifies its cause; it never selects another engine or uploads the plate.

The SDK has no printer connection, credentials, print command, queue or Library policy. The caller owns planning across plates, preview, persistence and the trust it assigns to a result.

### What a version identifies

Keep four identities separate in manifests and result recipes:

| Identity | What it identifies |
| --- | --- |
| Protocol version | The requests, responses and capability semantics the host and adapter understand |
| Engine version | Stable distribution ID, official source repository, upstream release and exact source commit |
| Build version | The particular adapter, patches, dependencies, toolchain, flags and target, with the artifact digest |
| Profile version | The exact native catalog and inherited preset contents, with their digests |

Record the effective selection and overrides alongside these identities and the input digest. A package version, SDK release or Prism3D version alone cannot identify a slice. Reject an incompatible protocol before work starts. A changed build or profile set is a new slice, not a retry of the old recipe.

Version the SDK and engine packages independently of Prism3D. A compatible engine update must not require an application rebuild. A new required host operation or a changed message meaning requires a new protocol version. Publish the supported versions and migration guidance with each SDK release. Test compatibility with the packaged example, not just callers in the same checkout.

### Building the adapters

Treat a manufacturer-maintained slicer fork as an independent upstream engine. Stock OrcaSlicer and Snapmaker Orca can share adapter code but have separate release streams, catalog compatibility, package identities and qualification. Family membership is descriptive only. A data-only preset pack can target a compatible engine without creating another engine. Neither a shared printer nor matching preset names establish compatibility.

Engine authors use a separate [Slic3r adapter SDK](https://github.com/prism3d-app/prism3d-slicer/blob/main/docs/adr/0002-distribution-adapters.md). It provides a default lifecycle from validation through cleanup, explicit extension points and a common conformance suite. Bind native settings and output handling to each pinned upstream revision. The app uses only the public slicing SDK. Loading Bambu Studio must not load PrusaSlicer or a separate Slic3r runtime. Other engines can implement the plate protocol directly. Do not impose a universal C++ ABI or expose replaceable internal algorithms as part of the protocol.

Fetch each distribution's official source at a full commit SHA. [Pin and verify](../development/ci.md#dependency-pinning) all inputs, including submodules, dependencies, toolchains and profile resources. Keep recipes and minimal reviewed build-time patches in the SDK repository. Do not maintain a Prism3D fork of the slicer, vendor source trees, rewrite slicing algorithms or use opaque third-party binaries. Explain each patch and when it can be removed. Exclude desktop UI, networking plugins, device integrations and host-side post-processing. If a required behavior cannot be preserved, mark it unsupported rather than quietly changing the profile.

Build a native reference from the same pinned upstream source and profiles as the WebAssembly target. Record any target-specific patches and flags. The reference is a test oracle, not a requirement to install a server executor or permission to run one. Existing native CLI isolation tests establish a different property and stay in place.

Before distribution, review the licenses of the actual engine, dependencies, glue and profiles. Retain attribution, notices and license texts. Provide the required corresponding source and source offer for each distributed build, including exact revisions, patches, scripts and instructions to rebuild it. An upstream homepage or a passing test is not clearance to ship.

### Consequences

- Good, because independent callers can exercise the same contract and engine packages without a workshop.
- Good, because a native comparison can distinguish a browser port regression from an upstream change.
- Bad, because each upstream update needs adapter review, two builds, profile checks and a renewed distribution review.
- Bad, because public consumers need explicit compatibility information even when Prism3D and the SDK change together.

### Confirmation

- Build and run the stand-alone example against the packaged public surface outside the app workspace. Slice and download a real toolpath without a workshop API or printer. Cancel a job, reject a malformed plate and complete the next job.
- For each advertised engine, build and target, run differential tests in a real browser and against its same-source native reference. Use identical fixtures and effective profiles. Compare parsed layers, placement, extrusion, tools, material changes, settings effects and diagnostics, not just exit codes or file sizes. Document tolerances and any ignored nondeterministic metadata. Block unexplained differences.
- Include independently known outcomes for transformed parts, paint, modifiers, unsupported settings and incompatible profiles. Measure load time, memory and slice time on representative plates. A native pass alone does not qualify a browser package.
- Vary protocol, build and profile versions independently. Check incompatible requests fail before slicing and exact recipes identify a changed input. Rebuild from the source offer and check the shipped notices and artifact provenance.
- For Beta, test stock OrcaSlicer and Snapmaker Orca on the same U1 plate. Qualify each against its own native reference, not against the other distribution. Test overlapping version and preset names. Updating or withdrawing one must not change the other's recipes or approvals.
- Qualify ELEGOO Slicer on Centauri Carbon and Centauri Carbon 2 against the matching ELEGOO release. Check bed selection and wipe positions on both printers, plus multicolor tool mapping, flushing and estimates on Carbon 2.
- Review rejects imports from app internals, arbitrary package JavaScript, unpinned inputs or any test that contacts a printer.

## Pros and Cons of the Options

### A public plate protocol and SDK in a separate repository, with an adapter per engine

- Good, because engines can change their internals without exposing those changes to every caller.
- Bad, because protocol changes require compatible releases and a tested consumer update.

### Publish the SDK from the Prism3D application repository

- Good, because a breaking change can update both sides in a single pull request.
- Bad, because adapter builds and external contributors take on the application repository's release and tooling requirements.

### Private bindings inside the Prism3D editor

- Good, because the first integration can use the editor's objects directly.
- Bad, because another caller would need to reproduce workshop state or extract a second contract.

### One C++ interface that all slicers must implement

- Good, because related engines could initially share more binding code.
- Bad, because a change to one fork's native types can force patches in every fork and exclude unrelated engines.

## More Information

[ADR 0034](0034-slicing.md) owns the editor and execution choices. [ADR 0002](0002-agpl.md) records Prism3D's license. The [native OrcaSlicer proof](../development/orca-server-slicer.md#proof-before-enablement) illustrates why runtime isolation and printer profile qualification are separate checks.

The [headless platform epic](https://github.com/prism3d-app/prism3d-slicer/issues/4) tracks both SDKs, experimental builds and engine qualification. [Browser integration](https://github.com/prism3d-app/prism3d/issues/1174) belongs to the [application epic](https://github.com/prism3d-app/prism3d/issues/1128). Its test packages prove host behavior, not [five-engine acceptance](https://github.com/prism3d-app/prism3d-slicer/issues/5). The existing [Slicer v2 Rust interface](../development/module-contracts.md#slicer-v2) is an in-process contract, not the SDK's public wire format.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
