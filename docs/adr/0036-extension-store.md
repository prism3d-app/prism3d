# Share one Extension Store for approved WebAssembly packages across apps

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-29

## Context and Problem Statement

How can Slicer load a new engine, and another app later add a different kind of extension, without giving downloaded code the authority of a signed-in workshop page?

## Decision Drivers

- The [element loader](0008-frontend-composition.md#loading-a-published-element) composes trusted apps. It does not isolate code from the page.
- A saved plate or design may depend on an exact extension version long after an update.
- A workshop may be offline. It must also be possible to withdraw a bad build.
- The first slicing packages should not need a complete storefront or a temporary, less restrictive loader.

## Considered Options

- One approved registry and browser runtime shared across apps
- A separate package loader in each app
- Let people install arbitrary modules from files or URLs

## Decision Outcome

Chosen option: **one approved registry and browser runtime shared across apps**. The Extension Store owns discovery, approval and package lifetime. Each app defines the operations and data it offers to an extension. For example, [Slicer](0034-slicing.md) requests a whole-plate engine; this does not give the engine access to Projects or to a CAD session.

### Headless store and workshop host

[Prism3D Extensions](https://github.com/prism3d-app/prism3d-extensions) owns the reusable package format, registry tooling, verifier, cache and browser execution boundary. Its standalone code is Apache-2.0. That grant does not change the [workshop license](0002-agpl.md) or the license of an extension. Keep an extension's notices and source obligations with its package.

Prism3D owns the storefront UI, sign-in, installation policy and grants. The trusted host selects the registry key, same-origin delivery directory, allowed operations and limits. It cancels the grant on logout or loss of access. The library receives the grant lifetime, not the session. Neither registry approval nor a cache hit grants workshop access.

Consume a reviewed, immutable library version. Before removing an in-tree implementation, run the existing browser tests against that dependency in both release hosts. Check denial, offline reuse, withdrawal during a job and recovery. A local checkout of the other repository must not be needed to build Prism3D.

### What can be installed

Only the Prism3D-approved registry can supply packages. Review each release, its publisher, requested capabilities, provenance, licenses and resource requirements before approval. An author signature alone is not approval. Never run code supplied by a project or load a module directly from a file, pasted URL or alternate registry.

Sign a versioned manifest binding the package ID, publisher, version, extension kind, compatible host and protocol versions, capabilities and SHA-256 digests of the WebAssembly module and all data files. A published version is immutable. The trusted host checks the registry signature, approval, compatibility and every digest before activation, including when loading cached bytes. Refuse unknown requirements and mismatched or incomplete packages.

Before the full Store interface exists, a release may bundle approved first-party packages and their signed registry metadata. Use the same verifier, pins, revocations, runtime and app contract as for a download. Bundling changes how the bytes arrive, not what they can do.

### What can run

An extension runs **only as WebAssembly in an isolated browser worker**. The trusted host supplies the worker, runtime and any reviewed toolchain glue. Packages cannot supply arbitrary JavaScript, import modules into the page, or render their own controls. Apps render declarative contributions with their own elements.

The host fetches packages, validates messages in both directions and exposes only the imports allowed for that extension kind and invocation. A worker alone is not a permission boundary. Give the module only the selected inputs and bounded private working memory. No DOM, network, ambient storage, session, credentials, printer access or general-purpose host calls. A package cannot grant itself access by declaring a capability. Enforce time, memory, input and output limits. On cancellation, timeout or a trap, stop the worker and discard partial and late replies without losing the app's document.

The server may deliver packages but never executes them. A [native slicer executable](0034-slicing.md#slicing-on-the-server) is qualified and deployed separately. Installing a browser package cannot install or enable one.

### Updates and offline use

Workshop Admins control installed versions and permissions. A person's [Slicer settings](0034-slicing.md#which-slicer-starts) can narrow those choices, never expand them. Turning an engine off for one person does not uninstall it for everyone.

For a disconnected installation an Admin can import the registry's signed package and metadata through the same verification path. A local file is a delivery method, not a source of trust. Devices load only the selected assets; caching them does not grant access.

Pin the exact version and digest used by a document or job. Verify a new version before making it available and leave the previous pin intact on failure. An explicit update or rollback may select another approved, compatible version for new work. Neither operation rewrites history or silently changes an open document.

Cache verified packages and signed registry state for offline use. Never accept older registry state to undo a known revocation. Offline, run only an already verified pin while its cached approval remains valid; explain when a package or fresh approval is needed. A disconnected browser cannot learn new revocations until it reconnects. On refresh, block revoked builds even if pinned, bundled or cached. Revocation takes precedence over rollback.

If an extension is missing, incompatible or blocked, open the document, preserve its data and name the unavailable version. Disable only the operations that need it. Neither opening a file nor failing to load a package authorizes a substitute or an upload.

### Consequences

- Good, because apps share one trust decision and recovery path without sharing access to their data.
- Good, because the first bundled packages exercise the eventual installation contract.
- Bad, because the host must maintain signing trust, compatibility checks, resource limits and offline revocation state.
- Bad, because an extension that needs a new host operation must wait for a reviewed contract change.

### Confirmation

- Exercise the same package bundled and downloaded. Reject an unapproved signer, altered manifest, swapped data file, corrupt cached module, incompatible protocol and undeclared import before execution.
- Use two app contracts to prove that approval for one does not grant the other. Reject package JavaScript, network and credential requests. Terminate an over-budget worker and run a valid invocation afterwards.
- Interrupt an update, reopen an exact pin offline, roll back and refresh after revocation. Verify that stale metadata, a bundle and a cache hit cannot restore a known revoked version. An unavailable dependency must not prevent viewing unrelated work.
- Review rejects a per-app trust bypass, an extension loaded as a published element or a server plugin.

## Pros and Cons of the Options

### One approved registry and browser runtime shared across apps

- Good, because withdrawing one build protects every app that uses it.
- Bad, because approval and runtime changes must account for every supported extension kind.

### A separate package loader in each app

- Good, because each app can choose its own release schedule and package format.
- Bad, because every app must implement verification, isolation, offline use and revocation correctly.

### Let people install arbitrary modules from files or URLs

- Good, because authors can distribute experiments without a registry review.
- Bad, because a shared file could direct the workshop to code nobody approved or can withdraw.

## More Information

[ADR 0003](0003-compile-time-crates.md#plugins) keeps plugins out of the server. [ADR 0037](0037-slicing-sdk.md) defines the slicing contract, not a second distribution channel. The [model-site browser extension](0024-model-connectors.md) is a different integration.

The [Extension Store epic](https://github.com/prism3d-app/prism3d/issues/1583) separates the [package verifier](https://github.com/prism3d-app/prism3d/issues/1592) and [worker isolation](https://github.com/prism3d-app/prism3d/issues/1593) needed for Beta Ready from later installation and discovery features.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
