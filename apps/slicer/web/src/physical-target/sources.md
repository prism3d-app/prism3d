# Slicer physical target catalog

Slicer reads the editor view of [the bundled hardware catalog](../../../../../shared/web/src/hardware-catalog/data.json), a generated projection of the
[Prism3D Hardware Catalog](https://github.com/prism3d-app/prism3d-hardware-catalog).
It works in either shell without a fleet, server job runner, slicing engine or
network fetch. Printers still owns equipment identity and readings. This is
local selection data under [ADR 0034](../../../../../docs/adr/0034-slicing.md)
and [ARCH-0004](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0004-hardware-catalog.md),
not engine qualification or a new service contract.

## Regenerate

From the repository root, with Python 3.11+ and ORAS available:

```sh
python3 -m tools.packaging.hardware_catalog
python3 -B -m unittest tools.packaging.tests.hardware_catalog_test tools.packaging.tests.hardware_catalog_parts_test
```

Only regeneration contacts GHCR. The [generator](../../../../../tools/packaging/hardware_catalog.py)
holds the release pin. It fetches by digest, verifies the raw OCI manifest and
the `application/vnd.prism3d.hardware-catalog.v1` artifact type, checks both
layers against their OCI descriptors, and checks the release tag, revision and
`catalog.sqlite.gz` checksum against the manifests before opening the database
read-only. The JSON keeps the catalog revision, complete manifest attribution
and maker credits, and the MIT notice. Review and commit the regenerated JSON
with any pin or projection change; never hand-edit it. Ordinary builds and
Workspace consume the committed file without ORAS or Python.

## What the projection means

- A model uses the producer's printer ID. It has a build volume only when
  a model-wide numeric polygon and height are published. Coordinates stay in
  machine millimetres. Subtract the published fixed keep-out polygons; an
  empty list means none are included in the release, not that the maker has
  ruled any out. `null` includes missing geometry (P1S) and models whose
  geometry varies by size (such as Snapmaker 2.0 and Voron 2.4).
- A plate or nozzle is listed only for an explicit `drop-in` row for that exact
  `(hardware_id, variant, printer_id)`. The picker does not widen a caveated
  fit or one scoped to a printer variant or tool position. No fit is inferred
  from names, prose, common interfaces, advertised sizes, or stock parts.
  Omitted parts are not necessarily incompatible.
- A plate is presented as the published product and uses the part ID, with
  `:variant` for distinct part variants. Its cosmetic `finish` comes from the
  pinned release's `sides.a.surface` and `sides.b.surface` facts, resolved by
  ID to `hardware_terms` in the `surfaces` vocabulary and read from `term.finish`.
  The [pinned plate schema][plate-schema] shares side facts across plate sizes;
  a variant fact for the same field overrides its product fact, even if the
  variant fact is unresolved. The picker selects a product, not a side: side A
  and, if documented, side B must resolve to the same `smooth`, `textured`,
  or `satin` finish. Missing, conditional, unsupported, or mixed finishes yield
  `null` for a neutral rendering.
  This hint drives only procedural appearance, not fit or slicing behavior.
  No finish is inferred from product or side labels, patterns, or IDs.
- A nozzle uses the part key plus its diameter in integer microns, material and
  flow. The tuple identifies the option independently of the order in which
  sizes are published. Diameter comes from a numeric `variants.diameter` fact;
  options without one are omitted. Unpublished material and flow are `null`,
  not assumed defaults.

## Editor reference: Snapmaker U1

The [editor reference input](reference-volume.ts) is separate from the U1
catalog row and is not an equipment assignment. It records the qualified
stock U1 0.4 mm envelope from
[OrcaSlicer v2.5.5, commit `3c88cf7`][u1-profile]. Its resolved XY polygon is
`(0.5, 1)`, `(270.5, 1)`, `(270.5, 271)`, `(0.5, 271)` mm and Z is
`0–270.05` mm, as checked in the [stock resolver proof][u1-proof]. The inherited
`bed_exclude_area` in [the toolchanger base][u1-base] is a single `0x0` sentinel,
not a polygon; there are no fixed XY keep-outs. The [profile inventory][u1-pin]
pins the machine row and its ancestors by digest. Only geometry facts are copied.

The printable front-left is offset from the plate-local machine origin
`(0, 0, 0)`. STL has no plate offset. For 3MF, use the same recovered source-plate
translation as plate preparation and the viewport. Do not derive the validation
envelope from imported bed dimensions or the preview grid. A different engine
target with no assigned geometry gets an unknown fit, not the U1 reference as a
substitute.

[plate-schema]: https://github.com/prism3d-app/prism3d-hardware-catalog/blob/4b85a9ddae5db055bcda43ac56b0e7557ce33558/schema/plate.schema.json
[u1-profile]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles/Snapmaker/machine/Snapmaker%20U1%20%280.4%20nozzle%29.json
[u1-base]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles/Snapmaker/machine/fdm_toolchanger.json
[u1-proof]: ../../../service/src/orca/u1_reference.rs
[u1-pin]: ../../../service/src/orca/stock/u1.sha256
