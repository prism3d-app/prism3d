# Publish one offline hardware catalog per release

- Status: proposed
- Date: 2027-01-01

## Context and Problem Statement

Slicer needs printer geometry and verified plate and nozzle choices without a
connected printer. Printers needs parts, size and fit evidence, and factory
fittings even when Slicer is not installed. Separate app imports could duplicate
the catalog in Workshop or let the two apps drift to different releases.

## Decision Drivers

- Follow [ARCH-0004](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0004-hardware-catalog.md):
  the catalog owns published hardware facts; Printers owns equipment, workshop
  stock, purchases and wear. Neither app writes to the catalog.
- Ordinary builds and runtime need no registry access. Keep Slicer's browser
  picker independent of Machines.
- Preserve source attribution, missing facts and explicit fit restrictions.

## Considered Options

- Have each app embed its own checked-in projection.
- Have a service open the catalog and make all browser reads through an API.
- Have Host publish a shared browser module backed by a single pinned projection.

## Decision Outcome

Choose the shared module, using the existing
[Host composition boundary](0008-frontend-composition.md). One reviewed generator
verifies the pinned OCI manifest, its layers and the publisher's manifest, then
produces one checked-in JSON artifact. It contains Slicer's constrained setup
view and Printers' lookup facts, with one release identity and set of credits.
Neither app privately bundles the artifact. The import map resolves both apps
to one physical file. Workshop serves it at `/assets/` even when the Slicer entry
is served from `/projects/assets/`. Standalone Printers and standalone Workspace
each include the same module at their own asset mount. Standalone Filament
omits it.

Part lookups expose declared sizes, fit, limits and sales links. A factory setup
lists only explicit fittings for the requested model and variant; fit is not
proof that a part ships with a printer. Missing values are not populated from
names, stock, neighboring variants or printer readings.

## Consequences

Catalog updates regenerate one artifact and can be tested without a network or
device. There is no new service or database. The module is read-only browser
reference data and does not confer authority to move stock or assign hardware.
The [ecosystem catalog view](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/diagrams/hardware-use.md)
records the existing pinned regeneration and offline Slicer path; its Today
view should be updated once the shared publication lands.
