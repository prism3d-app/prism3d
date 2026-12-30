import type { Mesh } from "@prism3d/shared/cad/result";
import type { OcctKernel, ShapeHandle } from "occt-wasm";
import type { MeshDetail } from "./engine";
import { withShapes } from "./parts";

/** The engine's own triangles. Points are repeated between faces, so the file writer joins them. */
export function meshOf(kernel: OcctKernel, shape: ShapeHandle, { linear, angular }: MeshDetail): Mesh {
  return withShapes(kernel, () => {
    const mesh = kernel.meshShape(shape, { linearDeflection: linear, angularDeflection: angular });
    return { points: mesh.positions, triangles: mesh.indices };
  });
}

/** One exchange file with every solid where it is in the design. */
export function stepOf(kernel: OcctKernel, shapes: readonly ShapeHandle[]) {
  return withShapes(kernel, (keep) => {
    const [only] = shapes;
    const whole = shapes.length === 1 && only !== undefined ? only : keep(kernel.makeCompound([...shapes]));
    return kernel.exportStep(whole, { unit: "mm" });
  });
}
