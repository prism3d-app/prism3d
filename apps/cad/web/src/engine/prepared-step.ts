import { type StepExchange, takeStepBodies } from "@prism3d/shared/cad/kernel";
import type { OcctKernel, ShapeHandle } from "occt-wasm";
import { PlacedExtent } from "../step/inspection";
import type { InspectedStep } from "./engine";

/** Owns inspected solids until the fixed step claims them, in this kernel only. */
export class PreparedStep {
  #prepared: { readonly source: Uint8Array; readonly solids: readonly ShapeHandle[] } | undefined;

  constructor(private readonly kernel: OcctKernel) {}

  inspect(exchange: StepExchange): InspectedStep {
    const units = exchange.lengthUnits();
    const names: (string | null)[] = [];
    const extent = new PlacedExtent();
    const read = exchange.takeSolids(this.kernel, (shape, name) => {
      const box = this.kernel.getBoundingBox(shape, { precise: true, useTriangulation: false });
      if (!Object.values(box).every(Number.isFinite)) return false;
      extent.add(box);
      names.push(name);
      return true;
    });
    if (read.status !== "ready") return read;
    for (const prior of this.#prepared?.solids ?? []) this.kernel.release(prior);
    this.#prepared = { source: exchange.source, solids: read.solids };
    return { status: "ready", inspection: { units, sizeMm: extent.size(), names } };
  }

  take(source: Uint8Array) {
    const prepared = this.#prepared;
    this.#prepared = undefined;
    // The attachment reader gives the engine its own buffer, not the one kept for undo.
    if (prepared && sameSource(prepared.source, source)) return { status: "ready", solids: prepared.solids } as const;
    for (const shape of prepared?.solids ?? []) this.kernel.release(shape);
    return takeStepBodies(source, this.kernel);
  }
}

const sameSource = (a: Uint8Array, b: Uint8Array) =>
  a === b || (a.length === b.length && a.every((byte, index) => byte === b[index]));
