export function fixture(name: "assembly" | "inch-block" | "open-surface") {
  // Independent CADProps exports already exercised by the Slicer suite.
  return Bun.file(new URL(`../../../../../slicer/web/src/open/__tests__/fixtures/step/${name}.step`, import.meta.url));
}
