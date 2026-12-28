import type { Geometry, Sight, Vector, ViewBody, ViewportPoint } from "@prism3d/shared/viewport";
import { dot, place, subtract } from "../../../../../shared/web/src/viewport/geometry";

export interface SurfacePoint {
  readonly position: Vector;
  readonly normal: Vector | null;
}

interface Intersection {
  readonly depth: number;
  readonly normal: Vector;
  readonly edgeLengths: number;
}

// Keep a click bounded without building or copying mesh data on the UI thread.
// Count occurrences, not unique meshes: each instance can occlude the others.
const MAX_PICK_TRIANGLES = 100_000;
// Below this sine of the corner angle, a skinny triangle is not a reliable plane.
const MIN_NORMAL_SINE = 1e-8;

const cross = ([x, y, z]: Vector, [a, b, c]: Vector): Vector => [y * c - z * b, z * a - x * c, x * b - y * a];
const vertexCount = ({ points, triangles }: Geometry) => triangles?.length ?? points.length / 3;

function trianglePoint({ geometry: { points, triangles }, transform }: ViewBody, corner: number): Vector {
  const index = 3 * (triangles?.[corner] ?? corner);
  const point: Vector = [points[index] ?? NaN, points[index + 1] ?? NaN, points[index + 2] ?? NaN];
  return transform ? place(point, transform) : point;
}

interface SightLine {
  readonly at: Vector;
  readonly toward: Vector;
}

function intersect({ at, toward }: SightLine, a: Vector, b: Vector, c: Vector): Intersection | null {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const from = subtract(at, a);
  const across = cross(toward, ac);
  const determinant = dot(ab, across);
  if (determinant === 0) return null;
  const u = dot(from, across) / determinant;
  if (u < 0 || u > 1) return null;
  const along = cross(from, ab);
  const v = dot(toward, along) / determinant;
  if (v < 0 || u + v > 1) return null;
  const depth = dot(ac, along) / determinant;
  if (!Number.isFinite(depth)) return null;
  return { depth, normal: cross(ab, ac), edgeLengths: Math.hypot(...ab) * Math.hypot(...ac) };
}

function surfacePoint({ at, toward }: SightLine, { depth, normal, edgeLengths }: Intersection): SurfacePoint {
  const length = Math.hypot(...normal);
  const [x, y, z] = normal;
  return {
    position: [at[0] + depth * toward[0], at[1] + depth * toward[1], at[2] + depth * toward[2]],
    normal: length > MIN_NORMAL_SINE * edgeLengths ? [x / length, y / length, z / length] : null,
  };
}

type SurfacePick = (sight: Sight, point: Pick<ViewportPoint, "x" | "y">) => SurfacePoint | null;

type SurfacePicker =
  | { readonly status: "empty" | "too-dense" }
  | { readonly status: "ready"; readonly pick: SurfacePick };

/** Test the actual displayed mesh triangles, not the plate grid or a part's bounding box. */
export function surfacePicker(bodies: readonly ViewBody[]): SurfacePicker {
  const meshes = bodies.filter(({ geometry, visible }) => !geometry.lines && visible !== false);
  const vertices = meshes.reduce((total, { geometry }) => total + vertexCount(geometry), 0);
  if (!vertices) return { status: "empty" };
  if (vertices > 3 * MAX_PICK_TRIANGLES) return { status: "too-dense" };
  return {
    status: "ready",
    pick: (sight, { x, y }) => frontmost(meshes, { at: sight.under(x, y), toward: sight.toward }),
  };
}

function frontmost(meshes: readonly ViewBody[], line: SightLine) {
  let nearest: Intersection | null = null;
  for (const body of meshes) {
    const end = vertexCount(body.geometry);
    for (let i = 0; i < end; i += 3) {
      const hit = intersect(line, trianglePoint(body, i), trianglePoint(body, i + 1), trianglePoint(body, i + 2));
      // An orthographic sight line starts on the target plane, which can be behind or ahead of the hit.
      // Greater signed depth is closer to the viewer, including when both depths are negative.
      if (hit && (!nearest || hit.depth >= nearest.depth)) nearest = hit;
    }
  }
  return nearest && surfacePoint(line, nearest);
}

export function surfaceReading(first: SurfacePoint, second: SurfacePoint) {
  const distanceMm = Math.hypot(...subtract(second.position, first.position));
  const a = first.normal;
  const b = second.normal;
  // The planes are unoriented: opposite normals describe parallel planes, not 180°.
  const planeAngleDegrees =
    a && b ? (Math.atan2(Math.hypot(...cross(a, b)), Math.abs(dot(a, b))) * 180) / Math.PI : null;
  return { distanceMm, planeAngleDegrees };
}
