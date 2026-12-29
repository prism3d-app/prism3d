import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cross, type Segment, type Triangle } from "./mesh-triangles";
import type { EdgeFeature, FaceFeature, SurfacePoint } from "./surface";

type Primitive = Segment | Triangle;

export type MeasurePick = ({ readonly kind: "point" } & SurfacePoint) | EdgeFeature | FaceFeature;

/** Length and distance in mm, area in square mm, and angles in degrees. */
export interface FeatureReading {
  readonly kind: "length" | "area" | "distance" | "angle";
  readonly value: number;
}

// Bound synchronous work per measurement: a triangle pair can test six edges against a triangle.
const MAX_PRIMITIVE_PAIRS = 4096;

const length = (v: Vector) => Math.hypot(...v);
const divide = ([x, y, z]: Vector, by: number): Vector => [x / by, y / by, z / by];
const triangleNormal = ([a, b, c]: Triangle) => cross(subtract(b, a), subtract(c, a));
const triangleEdges = ([a, b, c]: Triangle): readonly Segment[] => [
  [a, b],
  [b, c],
  [c, a],
];
const opposite = (a: number, b: number) => (a < 0 && b > 0) || (a > 0 && b < 0);

function signedHeight([x, y, z]: Vector, [nx, ny, nz]: Vector) {
  const a = x * nx;
  const b = y * ny;
  const c = z * nz;
  const height = a + b + c;
  // Allow for cancellation in a dot product, not a fixed spatial tolerance.
  const roundoff = 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), Math.abs(c));
  return Number.isFinite(height) && Math.abs(height) <= roundoff ? 0 : height;
}

function pointSegmentDistance(point: Vector, [a, b]: Segment) {
  const along = subtract(b, a);
  const from = subtract(point, a);
  const projection = dot(from, along);
  if (projection <= 0) return length(from); // Also covers a collapsed segment.
  if (projection >= dot(along, along)) return length(subtract(point, b));
  return length(cross(from, along)) / length(along);
}

function segmentDistance(first: Segment, second: Segment) {
  const alongFirst = subtract(first[1], first[0]);
  const alongSecond = subtract(second[1], second[0]);
  const normal = cross(alongFirst, alongSecond);
  const normalLength = length(normal);
  if (normalLength > 0) {
    const offset = subtract(second[0], first[0]);
    const unitNormal = divide(normal, normalLength);
    const t = dot(cross(offset, alongSecond), unitNormal) / normalLength;
    const u = dot(cross(offset, alongFirst), unitNormal) / normalLength;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return Math.abs(signedHeight(offset, unitNormal));
  }
  // For parallel lines or a closest line-line pair outside either trim, an endpoint suffices.
  return Math.min(
    pointSegmentDistance(first[0], second),
    pointSegmentDistance(first[1], second),
    pointSegmentDistance(second[0], first),
    pointSegmentDistance(second[1], first),
  );
}

function insideProjection(point: Vector, ab: Vector, ac: Vector, unitNormal: Vector) {
  // With a as origin, the three oriented sides have inward normals in the plane.
  return (
    signedHeight(point, cross(unitNormal, ab)) >= 0 &&
    signedHeight(subtract(point, ab), cross(unitNormal, subtract(ac, ab))) >= 0 &&
    signedHeight(point, cross(ac, unitNormal)) >= 0
  );
}

function segmentToTrianglePlane([start, end]: Segment, [a, b, c]: Triangle) {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const normal = cross(ab, ac);
  const normalLength = length(normal);
  if (normalLength === 0) return Infinity; // Only the triangle's edges remain.
  const unitNormal = divide(normal, normalLength);
  const from = subtract(start, a);
  const to = subtract(end, a);
  const firstHeight = signedHeight(from, unitNormal);
  const secondHeight = signedHeight(to, unitNormal);
  if (opposite(firstHeight, secondHeight)) {
    const t = firstHeight / (firstHeight - secondHeight);
    const hit: Vector = [(1 - t) * from[0] + t * to[0], (1 - t) * from[1] + t * to[1], (1 - t) * from[2] + t * to[2]];
    if (insideProjection(hit, ab, ac, unitNormal)) return 0;
  }
  return Math.min(
    insideProjection(from, ab, ac, unitNormal) ? Math.abs(firstHeight) : Infinity,
    insideProjection(to, ab, ac, unitNormal) ? Math.abs(secondHeight) : Infinity,
  );
}

function segmentTriangleDistance(segment: Segment, triangle: Triangle) {
  // If a disjoint closest pair is not at a segment endpoint or triangle edge,
  // the segment is parallel to the plane and we can slide the pair to one of those boundaries.
  let best = segmentToTrianglePlane(segment, triangle);
  for (const side of triangleEdges(triangle)) {
    if (best === 0) break;
    best = Math.min(best, segmentDistance(segment, side));
  }
  return best;
}

function triangleTriangleDistance(first: Triangle, second: Triangle) {
  // Test both sets of edges: either triangle can pierce the other's interior.
  let best = Infinity;
  for (const edge of triangleEdges(first)) {
    best = Math.min(best, segmentTriangleDistance(edge, second));
    if (best === 0) return 0;
  }
  for (const edge of triangleEdges(second)) {
    best = Math.min(best, segmentTriangleDistance(edge, first));
    if (best === 0) return 0;
  }
  return best;
}

function primitiveDistance(first: Primitive, second: Primitive) {
  if (first.length === 3) {
    return second.length === 3 ? triangleTriangleDistance(first, second) : segmentTriangleDistance(second, first);
  }
  return second.length === 3 ? segmentTriangleDistance(first, second) : segmentDistance(first, second);
}

function primitives(pick: MeasurePick): readonly Primitive[] {
  if (pick.kind === "face") return pick.triangles;
  if (pick.kind === "edge") return [pick.ends];
  return [[pick.position, pick.position]];
}

function pickDistance(first: MeasurePick, second: MeasurePick) {
  const a = primitives(first);
  const b = primitives(second);
  if (!a.length || !b.length || a.length * b.length > MAX_PRIMITIVE_PAIRS) return Infinity;
  let best = Infinity;
  for (const left of a) {
    for (const right of b) {
      best = Math.min(best, primitiveDistance(left, right));
      if (best === 0) return 0;
    }
  }
  return best;
}

function angleDirection(pick: MeasurePick): Vector | null {
  const vector = pick.kind === "edge" ? subtract(pick.ends[1], pick.ends[0]) : pick.normal;
  if (!vector) return null;
  const scale = Math.max(Math.abs(vector[0]), Math.abs(vector[1]), Math.abs(vector[2]));
  // Rescale even non-unit normals without overflowing or losing very small valid directions.
  return scale > 0 && Number.isFinite(scale) ? divide(vector, scale) : null;
}

function pairAngle(first: MeasurePick, second: MeasurePick) {
  if (first.kind !== second.kind) return null;
  const a = angleDirection(first);
  const b = angleDirection(second);
  return a && b ? (Math.atan2(length(cross(a, b)), Math.abs(dot(a, b))) * 180) / Math.PI : null;
}

function singleReading(pick: MeasurePick): readonly FeatureReading[] {
  if (pick.kind === "point") return [];
  const value =
    pick.kind === "edge"
      ? length(subtract(pick.ends[1], pick.ends[0]))
      : pick.triangles.reduce((sum, triangle) => sum + length(triangleNormal(triangle)) / 2, 0);
  return Number.isFinite(value) ? [{ kind: pick.kind === "edge" ? "length" : "area", value }] : [];
}

export function readFeatures(picks: readonly MeasurePick[]): readonly FeatureReading[] {
  const [first, second] = picks;
  if (!first) return [];
  if (picks.length === 1) return singleReading(first);
  if (picks.length !== 2 || !second) return [];
  const readings: FeatureReading[] = [];
  const distance = pickDistance(first, second);
  if (Number.isFinite(distance)) readings.push({ kind: "distance", value: distance });
  const angle = pairAngle(first, second);
  if (angle !== null) readings.push({ kind: "angle", value: angle });
  return readings;
}
