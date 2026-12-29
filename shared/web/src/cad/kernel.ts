import { OcctKernel, type ShapeHandle } from "occt-wasm";
import type { Mesh } from "./result";

export { readStepExchange, type StepExchange, type StepLimits, type StepSolidResult, takeStepBodies } from "./step";

/** Start a kernel only when the owning worker needs it. The caller owns its lifetime and all shape handles. */
export function startKernel(wasm: URL | ArrayBuffer) {
  return OcctKernel.init({ wasm });
}

export interface Drawing {
  readonly mesh: Mesh;
  /** Which triangles belong to which face, by its place in the topology. */
  readonly faces: readonly { readonly face: number; readonly first: number; readonly count: number }[];
}

/** The tolerance is a linear deflection in millimetres. */
export function drawShape(kernel: OcctKernel, shape: ShapeHandle, tolerance: number): Drawing {
  const mesh = kernel.meshShape(shape, { linearDeflection: tolerance });
  const places = [...(mesh.faceGroupsIndexed ?? [])];
  return {
    mesh: { points: mesh.positions, triangles: mesh.indices },
    faces: places.map((face, group) => ({
      face,
      // The kernel counts corners here, whatever its documentation says.
      first: (mesh.faceGroups?.[group * 3] ?? 0) / 3,
      count: (mesh.faceGroups?.[group * 3 + 1] ?? 0) / 3,
    })),
  };
}
