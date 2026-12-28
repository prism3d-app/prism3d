import { type Drawing, drawShape } from "@prism3d/shared/cad/kernel";
import type { Mesh } from "@prism3d/shared/cad/result";
import { OcctError, OcctErrorCode, type OcctKernel, type ShapeHandle } from "occt-wasm";
import { closed } from "./closed";

// The default matches CAD. A larger deflection sometimes lets OCCT triangulate a face
// it missed, but a coarser replacement must be complete and agree with the source solid.
const TOLERANCE_MM = 0.02;
const RETRIES_MM = [0.05, 0.1];
const RETRY_VOLUME_ERROR = 0.01;
const LARGE_VOLUME_ERROR = 0.05;

interface Budget {
  points: number;
  triangles: number;
}

function coversFaces(faces: Drawing["faces"], expected: number) {
  if (!expected || faces.length !== expected) return false;
  const seen = new Uint8Array(expected);
  for (const { face, count } of faces) {
    if (!count || face < 0 || face >= expected || seen[face]) return false;
    seen[face] = 1;
  }
  return true;
}

function centre(points: Float32Array, axis: number) {
  let low = Infinity;
  let high = -Infinity;
  for (let i = axis; i < points.length; i += 3) {
    const coordinate = points[i] ?? 0;
    low = Math.min(low, coordinate);
    high = Math.max(high, coordinate);
  }
  return (low + high) / 2;
}

// An open surface's signed tetrahedral sum depends on the origin. Use the centre of
// this part's bounds so moving a screw in an assembly doesn't change its warning.
function signedVolume({ points, triangles }: Mesh) {
  const x = centre(points, 0);
  const y = centre(points, 1);
  const z = centre(points, 2);
  let sum = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = (triangles[i] ?? 0) * 3;
    const b = (triangles[i + 1] ?? 0) * 3;
    const c = (triangles[i + 2] ?? 0) * 3;
    const ax = (points[a] ?? 0) - x;
    const ay = (points[a + 1] ?? 0) - y;
    const az = (points[a + 2] ?? 0) - z;
    const bx = (points[b] ?? 0) - x;
    const by = (points[b + 1] ?? 0) - y;
    const bz = (points[b + 2] ?? 0) - z;
    const cx = (points[c] ?? 0) - x;
    const cy = (points[c + 1] ?? 0) - y;
    const cz = (points[c + 2] ?? 0) - z;
    sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return sum / 6;
}

function draw(kernel: OcctKernel, solid: ShapeHandle, tolerance: number, left: Budget) {
  // Never mesh the original. Otherwise the next call may reuse its cached triangulation.
  const copy = kernel.copy(solid);
  try {
    const drawing = drawShape(kernel, copy, tolerance);
    return inspect(drawing, kernel.subShapeCount(copy, "face"), left);
  } catch (error) {
    if (error instanceof OcctError && error.code !== OcctErrorCode.OutOfMemory) return null;
    throw error;
  } finally {
    kernel.release(copy);
  }
}

function inspect({ mesh, faces }: Drawing, faceCount: number, left: Budget) {
  if (mesh.points.length / 3 > left.points || mesh.triangles.length / 3 > left.triangles) throw new RangeError();
  const balanced = closed(mesh);
  if (balanced === null) return null;
  const volume = signedVolume(mesh);
  // Judge orientation on the placed mesh, including any reflection, not the unplaced CAD shape.
  if (volume < 0) mesh.triangles.reverse();
  const complete = balanced && coversFaces(faces, faceCount);
  return { mesh, complete, volume: Math.abs(volume) };
}

function referenceVolume(kernel: OcctKernel, solid: ShapeHandle) {
  try {
    const volume = Math.abs(kernel.getVolume(solid));
    return Number.isFinite(volume) && volume > 0 ? volume : null;
  } catch (error) {
    if (error instanceof OcctError && error.code !== OcctErrorCode.OutOfMemory) return null;
    throw error;
  }
}

function bestMesh(kernel: OcctKernel, solid: ShapeHandle, left: Budget, expected: number | null) {
  const fine = draw(kernel, solid, TOLERANCE_MM, left);
  if (fine?.complete || !expected) return fine;
  for (const tolerance of RETRIES_MM) {
    const retry = draw(kernel, solid, tolerance, left);
    if (retry?.complete && Math.abs(expected - retry.volume) <= expected * RETRY_VOLUME_ERROR) return retry;
  }
  return fine;
}

export function stepMesh(kernel: OcctKernel, solid: ShapeHandle, left: Budget) {
  const expected = referenceVolume(kernel, solid);
  const result = bestMesh(kernel, solid, left, expected);
  if (!result) return null;
  const different = expected && Math.abs(expected - result.volume) > expected * LARGE_VOLUME_ERROR;
  const warning = different ? "step-shape" : result.complete ? null : "step-gaps";
  return { mesh: result.mesh, warning } as const;
}
