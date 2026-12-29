import { readStepExchange, type StepLimits } from "@prism3d/shared/cad/kernel";
import type { BoundingBox, OcctKernel } from "occt-wasm";

interface Part {
  readonly name: string | null;
  readonly boundsMm: Readonly<BoundingBox>;
}

type SolidSource =
  | { readonly status: "ready"; readonly source: Uint8Array<ArrayBuffer>; readonly parts: readonly Part[] }
  | { readonly status: "damaged" | "no-solids" };

/** Reads a fixed starting shape, not feature history. The loader's owner retains its kernel. */
export function readCadStep(file: Blob, load: () => Promise<OcctKernel>, limits: StepLimits = {}) {
  return readStepExchange<SolidSource>(file, limits, async (exchange) => {
    const kernel = await load();
    const parts: Part[] = [];
    const status = exchange.visitSolids(kernel, {
      solid(shape, name) {
        // Like the CAD modeling engine, do not accept a solid it cannot validate for later edits.
        if (!kernel.isValid(shape)) return false;
        parts.push({ name, boundsMm: kernel.getBoundingBox(shape) });
        return true;
      },
    });
    // The source is the neutral shape to reload for modeling, not the replaceable .cad result mesh.
    return status === "ready" ? { status, source: exchange.source, parts } : { status };
  });
}
