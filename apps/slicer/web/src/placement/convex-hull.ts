import type { Geometry, Transform, Vector } from "@prism3d/shared/viewport";
import { place } from "../../../../../shared/web/src/viewport/geometry";
import { intersectTriangle, type SightLine } from "../measure/mesh-intersection";
import { flatHull, simplex } from "./hull-flat";
import { emptyHull, type HullFace, type HullModel } from "./hull-model";
import { volumeHull } from "./hull-volume";

export type { HullFace, HullModel } from "./hull-model";

const maxCoordinate = 10_000_000;
const bounded = (point: Vector) => point.every((value) => Number.isFinite(value) && Math.abs(value) <= maxCoordinate);

/** Deterministic convex hull. Coplanar triangles are one face. Collinear input has no face. */
export function convexHull(points: readonly Vector[]): HullModel {
  if (points.length < 3) return emptyHull;
  const ids = simplex(points);
  return ids ? volumeHull(points, ids) : flatHull(points);
}

/** The hull face nearest the viewer. Depth uses the same signed sight parameter as mesh picking. */
export function frontFace(faces: readonly HullFace[], line: SightLine) {
  let depth = -Infinity;
  let index = -1;
  let triangle = 0;
  faces.forEach((face, faceIndex) => {
    face.triangles.forEach((corners, triangleIndex) => {
      const hit = intersectTriangle(line, corners);
      if (hit === null || hit < depth || (hit === depth && faceIndex > index)) return;
      depth = hit;
      index = faceIndex;
      triangle = triangleIndex;
    });
  });
  return index < 0 ? undefined : { index, depth, triangle };
}

function vertexIndices({ lines, points, triangles }: Geometry) {
  if (lines) return;
  const corners = triangles?.length ?? points.length / 3;
  if (!Number.isSafeInteger(corners) || corners % 3) return;
  const indices = new Set<number>();
  if (triangles) for (const index of triangles) indices.add(index);
  else for (let index = 0; index < points.length / 3; index++) indices.add(index);
  return indices;
}

function worldPoint(raw: Float32Array, index: number, transform?: Transform): Vector | undefined {
  const at = index * 3;
  const local: Vector = [raw[at] ?? NaN, raw[at + 1] ?? NaN, raw[at + 2] ?? NaN];
  if (!bounded(local)) return;
  const world = transform ? place(local, transform) : local;
  return bounded(world) ? world : undefined;
}

function platePoints(bodies: readonly { readonly geometry: Geometry; readonly transform?: Transform }[]) {
  const seen = new Set<string>();
  const points: Vector[] = [];
  for (const { geometry, transform } of bodies) {
    const indices = vertexIndices(geometry);
    if (!indices) return;
    for (const index of indices) {
      const world = worldPoint(geometry.points, index, transform);
      if (!world) return;
      const key = world.map((value) => Math.round(value * 1e6)).join(":");
      if (seen.has(key)) continue;
      seen.add(key);
      points.push(world);
    }
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return points;
}

export function occurrenceHull(
  bodies: readonly { readonly geometry: Geometry; readonly transform?: Transform }[],
): HullModel | "invalid" {
  const points = platePoints(bodies);
  return points ? convexHull(points) : "invalid";
}
