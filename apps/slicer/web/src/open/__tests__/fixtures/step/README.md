# Public STEP fixtures

These unmodified [CADProps sample files](https://www.cadprops.com/examples) are
original synthetic geometry published by CADProps under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). CADProps records
`scripts/make_samples.py` at source revision
`27af64443aab95059aefa76ad27cefd267ebfbc4` as the generator. The files identify
the writer as the Open CASCADE 7.9 STEP processor (AP214). They exercise a
separate producer from Prism3D, not a different kernel family.

- [`inch-block.step`](https://www.cadprops.com/samples/inch-block.step):
  One closed 1 × 2 × 3 in solid at the origin; 25.4 × 50.8 × 76.2 mm after import.
  [Published SHA-256](https://www.cadprops.com/guides/step-inch-unit-check/#section-4):
  `42aba73b93cce5b84fdb165da0dfda9558e9a1c567654f0f2fad0de678c98fdc`.
- [`assembly.step`](https://www.cadprops.com/samples/assembly.step):
  Two occurrences of one 10 × 20 × 30 mm block, at (0, 0, 0) and (40, 0, 0) mm.
  [Published SHA-256](https://www.cadprops.com/guides/step-assembly-instance-properties-case/#section-4):
  `b57f6b685994e0fb3305243de5bff74a357736f7be98175a754e6e2b808eaabe`.
- [`open-surface.step`](https://www.cadprops.com/samples/open-surface.step):
  One planar 20 × 30 mm face in an open shell, with no solid.
  [Published SHA-256](https://www.cadprops.com/guides/step-open-surface-volume-case/#section-4):
  `3b9cfe6e949f4ab6b11716cc6d566a908d2077acfcfa5bc08fba18e5a677029c`.

The tests use the checked-in files directly, without the writer or any network
access. Run just these cases from the repository root:

```sh
bun test --preload ./shared/web/__tests__/setup.ts apps/slicer/web/src/open/__tests__/step.test.ts --test-name-pattern 'public CADProps STEP fixtures'
```
