import type { Recipe } from "@prism3d/cad-sdk";
import type { SignedCatalog } from "@prism3d/extensions";
import type { CadPin } from "@prism3d/extensions/cad";
import { authorizedOperation } from "../authorized";

export { refreshCatalog } from "@prism3d/extensions/cad";

// Fixed worker page plus the small source, result and transient copies.
const FIXTURE_WORKING_BYTES = 65536 + 8 * 3;

// Test only: one already-placed, exact 3-byte point. This is not a geometric engine or a production qualification.
export function pointOperation(selection: CadPin) {
  return {
    selection,
    expectedBytes: 3,
    maxWorkingBytes: FIXTURE_WORKING_BYTES,
    requirements(recipe: Recipe) {
      const [input] = recipe.inputs;
      if (
        input?.space !== "design" ||
        input.bytes !== 3 ||
        Object.keys(recipe.parameters).length ||
        input.references.length
      ) {
        return null;
      }
      return { errorMm: 0, workingBytes: FIXTURE_WORKING_BYTES, outputBytes: 3 };
    },
    accepts: (_recipe: Recipe, output: ArrayBuffer) => output.byteLength === 3,
  };
}

export function openFixtureOperation(
  selection: CadPin,
  catalog: SignedCatalog,
  publicKey: string,
  lifetime = new AbortController().signal,
) {
  const host = {
    assetBase: "/fixture/",
    lifetime,
    grant: selection,
    qualified: selection,
    limits: { inputBytes: 3, outputBytes: 3, timeoutMs: 5000 },
  };
  return authorizedOperation({ catalog, publicKey, host, source: "release" }, pointOperation(selection));
}
