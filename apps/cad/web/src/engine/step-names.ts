import { digestOf } from "@prism3d/shared/cad/result";
import { OcctError, type OcctKernel, type ShapeHandle } from "occt-wasm";
import { faceNameOf } from "../design/names";
import type { Named } from "./history";

// Naming is optional; a complex source must still be usable as a body.
const FACE_LIMIT = 10_000;
const BYTE_LIMIT = 64 * 1024 * 1024;
type FaceReader = Pick<OcctKernel, "getSubShapes" | "toBREPBinary" | "release">;
interface Budget {
  faces: number;
  bytes: number;
}

/** `import` v1 keeps placed solid order, not kernel face order. Releases the transferred solids on failure. */
export function namedStepSolids(kernel: FaceReader, step: string, solids: readonly ShapeHandle[]): Named[] {
  const budget = { faces: FACE_LIMIT, bytes: BYTE_LIMIT };
  try {
    return solids.map((shape, at) => ({
      shape,
      names: namesOf(step, at + 1, signaturesOf(kernel, shape, budget)),
      // A signature can fail or repeat, and boolean history can omit a face.
      allowsUnnamed: true,
    }));
  } catch (error) {
    for (const solid of solids) kernel.release(solid);
    throw error;
  }
}

function namesOf(step: string, body: number, keys: readonly string[]): Named["names"] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const occurrence = body.toString(36);
  return keys.map((key) => (counts.get(key) === 1 ? [faceNameOf(step, "import", `${occurrence}_${key}`)] : []));
}

function signaturesOf(kernel: FaceReader, shape: ShapeHandle, budget: Budget): readonly string[] {
  if (budget.faces <= 0 || budget.bytes <= 0) return [];
  let faces: readonly ShapeHandle[] = [];
  try {
    faces = kernel.getSubShapes(shape, "face");
    budget.faces -= faces.length;
    if (budget.faces < 0) return [];
    return signatures(kernel, faces, budget);
  } catch (error) {
    if (error instanceof OcctError || error instanceof RangeError) return [];
    throw error;
  } finally {
    for (const face of faces) kernel.release(face);
  }
}

/** Serialize the exact trimmed, placed face before CAD tessellates it or runs another step. */
function signatures(kernel: FaceReader, faces: readonly ShapeHandle[], budget: Budget) {
  const keys: string[] = [];
  for (const face of faces) {
    const bytes = kernel.toBREPBinary(face);
    budget.bytes -= bytes.byteLength;
    if (budget.bytes < 0) return [];
    keys.push(digestOf(bytes).slice(0, 28));
  }
  return keys;
}
