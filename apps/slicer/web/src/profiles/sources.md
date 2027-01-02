# Offline print profile defaults

[ARCH-0007](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0007-print-profiles.md)
separates editing references from engine installation. Both shells can use
[defaults.json](defaults.json) offline. The [adoption decision][adoption] covers
167 exact printer ID, nominal nozzle diameter (integer microns) and material
type combinations. These are **not** all combinations of the ten printers,
four diameters and thirteen materials. No row means no default. For example,
`bambu-a1 / 400 / pla` supplies two walls and 0.2 mm regular layers, not
the branded first-use preset. There is no `401` micron fallback.

Each setup points to three of 107 shared machine, filament and process
profiles. Keep all 91 definitions and settings, including the source key and
zero-based parent chain index or declaration. Preserve surface-specific and
unsupported values, automatic modes, percentage bases, dependencies, tools and
flow variants. A nominal diameter does not assert a fitted part, and a preset
does not establish hardware limits or qualify an engine. No native presets,
scripts or executables are imported.

## Reproduce or update the projection

Use Python 3.11.4+ and ORAS (verified with 1.3.5) from the repository root:

```sh
python3 -m tools.packaging.print_profile_catalog
python3 -B -m unittest tools.packaging.tests.print_profile_catalog_test
```

Only explicit regeneration contacts GHCR. Ordinary builds and tests need no
registry access. The [generator](../../../../../tools/packaging/print_profile_catalog.py)
pins the [verified public 2027.1.0 release][release], not a review build or
`latest`. It fetches by digest, checks the OCI manifest, version, source,
revision and seven typed layers against the [publication contract][contract],
then checks the external manifest pin, approvals, license and file hashes.
The hardware and filament revisions match the app's respective `2027.1.1`
catalogs at adoption. The decompressed database must match its own pin
before SQLite opens it read-only.

The [reader](../../../../../tools/packaging/print_profile_projection.py)
checks SQLite v1, integrity, foreign keys, targets, identities and origins.
It reconstructs the canonical profile, setup and complete review digests,
then writes only the compact projection, full parsed manifest and notices.
The offline tests repack the committed records in SQLite and verify the
review digests independently of SQLite page layout.

[accepted.json](accepted.json) is append-only. Each entry is the lowercase
SHA-256 of the UTF-8 bytes of `JSON.stringify([reference, manifestSha256,
setup, machine, filament, process])`, using the objects in their emitted
property order. There is no trailing newline in the hashed bytes. Keep old
hashes so saved snapshots can be checked without replacing their values
with today's defaults. Do not hand-edit or reformat either JSON file.

For a new release, review the producer and consumer decisions, reference
revisions, rights, source availability and coverage **before** changing the
pins. Regenerate and review both files with the pin change. The generator
stages the files before replacement and adds verified hashes before swapping
the defaults, so the prior projection remains usable on failure. Roll back
by restoring the prior pins and defaults, not by moving tags or removing
historical hashes.

## Attribution and corresponding source

Modified: 2027-01-02. Prism3D repackaged the resolved SQLite rows as shared
offline JSON records and calculated snapshot fingerprints. The full release
notice, modification record, credits, source directions and license texts
are preserved verbatim in `defaults.json` under `notices`. Retain them with
redistributed copies. See `NOTICE.md` there for exact reconstruction commands.

- [Bambu Lab and Bambu Studio contributors][bambu]: AGPL-3.0-only for covered
  material (`BambuStudio-LICENSE`). Original Prism3D catalog work:
  AGPL-3.0-or-later (`LICENSE`). The hardware and filament references retain
  their respective MIT terms (`hardware-LICENSE`, `filament-LICENSE`).
- Download and extract the [pinned source archive][source] for the generator,
  schema, source locks and scripts. Follow the bundled notice to rebuild
  the editable settings. The [published revision][tagged] also includes
  release packaging and the independent reader. Inspect upstream parents
  and includes at `https://github.com/{repository}/blob/{commit}/{path}`
  using `manifest.source` and each recorded path.

[adoption]: https://github.com/prism3d-app/prism3d/issues/2111#issuecomment-8308782676
[release]: https://github.com/prism3d-app/prism3d/issues/2111#issuecomment-8309163494
[contract]: https://github.com/prism3d-app/prism3d-print-profile-catalog/blob/f22921d32553f78b4c8ca06838de6be747b29521/docs/publication.md#sqlite-artifact
[tagged]: https://github.com/prism3d-app/prism3d-print-profile-catalog/tree/f22921d32553f78b4c8ca06838de6be747b29521
[source]: https://codeload.github.com/prism3d-app/prism3d-print-profile-catalog/tar.gz/0429b355128a17882cf5f7fd6fb7bf5421519a0c
[bambu]: https://github.com/bambulab/BambuStudio/tree/37b8262fb69d520d4350a247476e72b22ea8a3bf/resources/profiles/BBL
