# Slicer physical target catalog

Slicer owns the small offline selection catalog in [catalog.ts](catalog.ts).
It works in either shell without a fleet, server job runner or slicing engine.
Printers still owns equipment identity and readings. The IDs and labels below
reuse its [existing model entries](../../../../printers/service/src/printers/models.rs)
as checked at app commit `f586a14e89ce2f29e0bebfce19bb1f7666860b9b`. Do not match
labels, generic model IDs, mesh bounds or an imported bed to a physical target.
This is local selection data under [ADR 0034](../../../../../docs/adr/0034-slicing.md);
it adds no owner, service contract or distribution mechanism.

## Version 1: stock A1 mini and P1S

These two single-nozzle models have maker evidence for different envelope sizes
and usable shapes: a full 180 mm square and a 256 mm outline with a corner cut
out. The outlines are in machine millimetres, with X right, Y back and (0, 0)
at the front left. The planar area is the outline minus the keep-outs.
A surface choice uses the same volume for that model; it does not change
coordinates or dimensions.

- `bambu-a1-mini`: 180 × 180 mm, 180 mm high, no fixed XY keep-out.
  Textured PEI (default) and Smooth PEI.
- `bambu-p1s`: 256 × 256 mm, **250 mm** high, 18 × 28 mm front-left keep-out.
  Textured PEI (default) and Bambu Engineering.

- **Geometry:** Bambu Lab's Bambu Studio release `v02.09.02.65`, pinned to
  [`7aff212e8ab491fb29065973e65de5e5fe0918b8`][bbl]. Read `printable_area`,
  `printable_height` and `bed_exclude_area` from the [A1 mini 0.4][mini-profile]
  and [P1S 0.4][p1s-profile] rows. P1S inherits XY from [the family profile][family]
  and Z from [the machine common profile][common], but overrides the family
  keep-out. The other three diameters for each model inherit these geometry
  facts unchanged. The maker's [print volume note][limits]
  confirms the stock P1S restriction; 256 mm is its advertised travel height,
  not the stock printable height. The default envelope is not clearance for
  purge lines, brims, tool moves or other job-dependent features.
- **Surfaces and stock nozzles:** Bambu Lab's [A1 mini technical sheet][mini-pdf]
  (SHA-256 `440a12414d1022ef1a67147fd6013145bbbc84c6348b30df804a19d1f7b24cef`)
  lists textured and smooth PEI. Its [P1S technical sheet][p1s-pdf]
  (SHA-256 `95b14783bd5bb4cdbd12899ad7ba483360c3fe1cbf5043154b72e7d5c82ea6c1`)
  lists textured PEI and Engineering, and the [Engineering accessory][engineering]
  lists P1S, not A1 mini. The pinned [A1 mini model][mini-model] also excludes
  Engineering. The sheets give 0.4 mm stainless steel as stock; the pinned
  [A1 mini][mini-model] and [P1S][p1s-model] model rows give Textured PEI as
  the default surface. These are suggestions, never installed readings.
- **Optional nozzles:** Bambu Lab's [A-series hotends][mini-nozzle] explicitly
  list A1 mini, and its [P1-series hotends][p1s-nozzle] list the same optional
  material/diameter pairs: stainless steel at 0.2 mm, hardened steel at 0.4,
  0.6 and 0.8 mm. The [maker's nozzle guide][nozzles] confirms the fit and
  the P1S stock nozzle. The store and wiki pages are live references, checked
  2026-12-30. For those four options in that order, the exact manufacturer
  store SKUs checked were `737888342695104557`, `737888342695104542`,
  `737888342695104547`, `737888342695104552` (A1 mini) and `41070413774984`,
  `40923060797576`, `40923060830344`, `40923060863112` (P1 Series, complete
  hotends). The diameters are also corroborated by the pinned model rows.

Only the named surfaces and standard-flow hotends are in version 1. Other
options (including high-flow and aftermarket parts) are out of catalog scope,
not necessarily physically incompatible. A missing selection is unknown; a
supplied value or combination outside the catalog is unsupported. No fallback
geometry or option is inferred, and factory defaults never fill unknown facts.
This catalog is not a claim that a slicing build is installed or supports a
particular setup.

## Editor reference: Snapmaker U1

The [editor reference input](reference-volume.ts) is not a catalog row or an
equipment assignment. It records the qualified stock U1 0.4 mm envelope from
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

## Maintenance and redistribution

Keep factual dimensions, compatibility and identifiers only. The source
profiles are from [Bambu Lab and contributors, AGPL-3.0][license], compatible
with this repository's AGPL. No presets, profile structure, firmware, G-code,
software, textures, CAD, images or manufacturer prose are redistributed, and
the source files are not build or runtime inputs. Likewise the Printers
maintenance and Filament reference data are not physical target specifications.

For a new model or data correction, start with the exact Printers identity and
record authoritative evidence for the stock origin, outline, keep-outs, height
and each option. Pin the source revision or bytes when available, and record the
exact facts and review date for live references. Leave an unverified row or
option out instead of inferring it from a sibling. Update the catalog version,
this record and the owned tests together. Do not expand fleet or engine
contracts here.

[bbl]: https://github.com/bambulab/BambuStudio/tree/7aff212e8ab491fb29065973e65de5e5fe0918b8
[license]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/LICENSE
[mini-profile]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/Bambu%20Lab%20A1%20mini%200.4%20nozzle.json
[p1s-profile]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/Bambu%20Lab%20P1S%200.4%20nozzle.json
[mini-model]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/Bambu%20Lab%20A1%20mini.json
[p1s-model]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/Bambu%20Lab%20P1S.json
[family]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/fdm_bbl_3dp_001_common.json
[common]: https://github.com/bambulab/BambuStudio/blob/7aff212e8ab491fb29065973e65de5e5fe0918b8/resources/profiles/BBL/machine/fdm_machine_common.json
[limits]: https://wiki.bambulab.com/en/knowledge-sharing/print-volume-limitations
[mini-pdf]: https://store.bblcdn.com/6cddc28fcb5a4a34975cfc7a23c83491.pdf
[p1s-pdf]: https://store.bblcdn.com/s7/default/9e9c1948dd61491199a52c3f1497b9c7/bambu-lab-P1S-tech-specs.pdf
[engineering]: https://us.store.bambulab.com/products/bambu-engineering-plate
[mini-nozzle]: https://us.store.bambulab.com/products/bambu-hotend-a1-a2
[p1s-nozzle]: https://us.store.bambulab.com/products/bambu-hotend-p1-series
[nozzles]: https://wiki.bambulab.com/en/filament-acc/acc/nozzles
[u1-profile]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles/Snapmaker/machine/Snapmaker%20U1%20%280.4%20nozzle%29.json
[u1-base]: https://github.com/OrcaSlicer/OrcaSlicer/blob/3c88cf761ea11187b6b7fb48b2e0dd85ddf8a49a/resources/profiles/Snapmaker/machine/fdm_toolchanger.json
[u1-proof]: ../../../service/src/orca/u1_reference.rs
[u1-pin]: ../../../service/src/orca/stock/u1.sha256
