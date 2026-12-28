import type { Mesh } from "@prism3d/shared/cad/result";
import type { Vector } from "@prism3d/shared/viewport";
import { Contours } from "./contours";
import { SEAM_TOLERANCE_MM, type SectionFrame } from "./frame";

// Sectioning is synchronous: bound the linear scan of saved meshes and, separately,
// the contour work (pair checks and triangulation can be quadratic).
const MAX_MESH_POINTS = 1_000_000;
const MAX_MESH_TRIANGLES = 1_000_000;
const MAX_CUT_TRIANGLES = 4_096;

function meshPoint(points: Float32Array, index: number): Vector {
  const at = index * 3;
  return [points[at] ?? NaN, points[at + 1] ?? NaN, points[at + 2] ?? NaN];
}

function measure(points: Float32Array, frame: SectionFrame): Float64Array | undefined {
  const distances = new Float64Array(points.length / 3);
  let low = 0;
  let high = 0;
  for (let vertex = 0; vertex < distances.length; vertex++) {
    const point = meshPoint(points, vertex);
    if (!point.every(Number.isFinite)) return undefined;
    const distance = frame.distance(point);
    const side = Math.abs(distance) <= SEAM_TOLERANCE_MM ? 0 : distance;
    distances[vertex] = side;
    low = Math.min(low, side);
    high = Math.max(high, side);
  }
  return low < 0 && high > 0 ? distances : undefined;
}

interface Corner {
  readonly point: Vector;
  readonly distance: number;
}

function edgeHit(from: Corner, to: Corner): Vector | undefined {
  if (from.distance === 0) return from.point;
  if (to.distance === 0 || Math.sign(from.distance) === Math.sign(to.distance)) return undefined;
  const [x, y, z] = from.point;
  const [a, b, c] = to.point;
  const t = from.distance / (from.distance - to.distance);
  return [x + (a - x) * t, y + (b - y) * t, z + (c - z) * t];
}

function crossing(contours: Contours, a: Corner, b: Corner, c: Corner) {
  const [first, second] = [edgeHit(a, b), edgeHit(b, c), edgeHit(c, a)].filter((hit) => hit !== undefined);
  return !!first && !!second && contours.add(first, second);
}

function planeEdge(contours: Contours, a: Corner, b: Corner, c: Corner) {
  const side = (distance: number) => (distance < 0 ? "negative" : "positive");
  if (a.distance !== 0) return contours.add(b.point, c.point, side(a.distance));
  if (b.distance !== 0) return contours.add(c.point, a.point, side(b.distance));
  return contours.add(a.point, b.point, side(c.distance));
}

function cutKind(a: number, b: number, c: number) {
  if (Math.min(a, b, c) < 0 && Math.max(a, b, c) > 0) return crossing;
  if (Number(a === 0) + Number(b === 0) + Number(c === 0) === 2) return planeEdge;
  // A coplanar triangle is an existing face, not a new section segment.
  return undefined;
}

function fitsBudget(pointCount: number, triangleCount: number) {
  return (
    Number.isInteger(pointCount) &&
    Number.isInteger(triangleCount) &&
    pointCount <= MAX_MESH_POINTS &&
    triangleCount <= MAX_MESH_TRIANGLES
  );
}

export function sectionLoops({ points, triangles }: Mesh, frame: SectionFrame) {
  const pointCount = points.length / 3;
  if (!fitsBudget(pointCount, triangles.length / 3)) return undefined;
  const distances = measure(points, frame);
  if (!distances) return undefined;
  return trace(points, triangles, distances, frame);
}

function trace(points: Float32Array, triangles: Uint32Array, distances: Float64Array, frame: SectionFrame) {
  const contours = new Contours(frame);
  let cutTriangles = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i] ?? -1;
    const b = triangles[i + 1] ?? -1;
    const c = triangles[i + 2] ?? -1;
    const da = distances[a];
    const db = distances[b];
    const dc = distances[c];
    if (da === undefined || db === undefined || dc === undefined) return undefined;
    const add = cutKind(da, db, dc);
    if (!add) continue;
    if (++cutTriangles > MAX_CUT_TRIANGLES) return undefined;

    const first = { point: meshPoint(points, a), distance: da };
    const second = { point: meshPoint(points, b), distance: db };
    const third = { point: meshPoint(points, c), distance: dc };
    if (!add(contours, first, second, third)) return undefined;
  }
  return contours.loops();
}
