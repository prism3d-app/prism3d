import type { Geometry, Transform, Vector } from "@prism3d/shared/viewport";
import { dot, IDENTITY, place, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cross, type Triangle, triangleNormal } from "../measure/mesh-triangles";

export interface LayFlatInput {
  /** Triangles of the selected face and the picked point, both in the active plate frame. */
  readonly face: readonly Triangle[];
  readonly anchor: Vector;
  /** All drawable leaves of this occurrence, with their current plate-local placements. */
  readonly bodies: readonly { readonly geometry: Geometry; readonly transform?: Transform }[];
}

type Refusal = "invalid-face" | "not-planar" | "unsupported-face" | "below-plate" | "invalid-geometry";
type LayFlatResult =
  | { readonly status: "ready"; readonly correction: Transform }
  | { readonly status: "unchanged" }
  | { readonly status: "refused"; readonly reason: Refusal };

const mm = 0.0001;
const angle = 1e-8;
const maxCoordinate = 10_000_000;
const up: Vector = [0, 0, 1];

function bounded(point: Vector) {
  return point.every((value) => Math.abs(value) <= maxCoordinate);
}

function validTriangle(triangle: Triangle) {
  return triangle.every(bounded) ? triangleNormal(triangle) : null;
}

function planeDistance(point: Vector, anchor: Vector, normal: Vector) {
  return dot(subtract(point, anchor), normal);
}

function planar(face: readonly Triangle[], anchor: Vector, normal: Vector) {
  for (const triangle of face) {
    const next = validTriangle(triangle);
    if (!next || Math.abs(dot(next, normal)) < 1 - angle) return false;
    if (triangle.some((point) => Math.abs(planeDistance(point, anchor, normal)) > mm)) return false;
  }
  return true;
}

function reverse([x, y, z]: Vector): Vector {
  return [-x, -y, -z];
}

function distanceRange(
  { geometry: { points, triangles, lines }, transform = IDENTITY }: LayFlatInput["bodies"][number],
  anchor: Vector,
  plane: Vector,
) {
  const corners = triangles?.length ?? points.length / 3;
  if (lines || !Number.isSafeInteger(corners) || corners % 3) return;
  let low = 0;
  let high = 0;
  for (let corner = 0; corner < corners; corner++) {
    const at = 3 * (triangles?.[corner] ?? corner);
    const point = place([points[at] ?? NaN, points[at + 1] ?? NaN, points[at + 2] ?? NaN], transform);
    if (!bounded(point)) return;
    const distance = planeDistance(point, anchor, plane);
    low = Math.min(low, distance);
    high = Math.max(high, distance);
  }
  return { low, high };
}

function supportSide({ bodies, anchor }: LayFlatInput, plane: Vector): Vector | Refusal {
  let low = 0;
  let high = 0;
  for (const body of bodies) {
    const range = distanceRange(body, anchor, plane);
    if (!range) return "invalid-geometry";
    low = Math.min(low, range.low);
    high = Math.max(high, range.high);
  }
  const positive = high > mm;
  const negative = low < -mm;
  // Determine the inward side from the actual geometry, not winding or the import transform's determinant.
  if (positive && negative) return "below-plate";
  if (positive === negative) return "unsupported-face";
  return positive ? plane : reverse(plane);
}

function rotateVector(vector: Vector, axis: Vector, sine: number, cosine: number): Vector {
  const turned = cross(axis, vector);
  const same = dot(axis, vector) * (1 - cosine);
  const component = (index: 0 | 1 | 2) => vector[index] * cosine + turned[index] * sine + axis[index] * same;
  return [component(0), component(1), component(2)];
}

export function alignUp(normal: Vector): Transform {
  const axis = cross(normal, up);
  const sine = Math.hypot(...axis);
  const cosine = dot(normal, up);
  if (sine <= Number.EPSILON) return cosine > 0 ? IDENTITY : [IDENTITY[0], [0, -1, 0], [0, 0, -1], IDENTITY[3]];
  const unit: Vector = [axis[0] / sine, axis[1] / sine, axis[2] / sine];
  const rotate = (vector: Vector) => rotateVector(vector, unit, sine, cosine);
  return [rotate(IDENTITY[0]), rotate(IDENTITY[1]), rotate(IDENTITY[2]), IDENTITY[3]];
}

/** Produce one correction for the whole occurrence. Do not change any leaf or the document here. */
export function layFlat(input: LayFlatInput): LayFlatResult {
  const { face, anchor } = input;
  const first = face[0];
  const normal = first && bounded(anchor) ? validTriangle(first) : null;
  if (!normal) return { status: "refused", reason: "invalid-face" };
  if (!planar(face, anchor, normal)) return { status: "refused", reason: "not-planar" };
  const inward = supportSide(input, normal);
  if (typeof inward === "string") return { status: "refused", reason: inward };
  const rotation = alignUp(inward);
  if (rotation === IDENTITY && Math.abs(anchor[2]) <= mm) return { status: "unchanged" };
  const [x, y, z] = rotation;
  const destination: Vector = [anchor[0], anchor[1], 0];
  return { status: "ready", correction: [x, y, z, subtract(destination, place(anchor, rotation))] };
}
