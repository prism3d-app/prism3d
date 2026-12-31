import type { Bounds, Geometry, ViewBody } from "@prism3d/shared/viewport";
import { dot, IDENTITY, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { CHUNK_CORNERS, chunksFor } from "./mesh-chunks";
import { cornerOffset, placeTriangle, triangleAt, triangleNormal } from "./mesh-triangles";
import { PLANE_DISTANCE_MM } from "./planar-region";

type Plane = readonly [x: number, y: number, z: number, offset: number];

function pickedPlane({ geometry, transform = IDENTITY }: ViewBody, corner: number): Plane | undefined {
  const triangle = placeTriangle(triangleAt(geometry, corner), transform);
  const normal = triangleNormal(triangle);
  if (!normal) return;
  // Pull the world plane back to mesh space without changing its millimetre tolerance.
  const [x, y, z, origin] = transform;
  return [dot(normal, x), dot(normal, y), dot(normal, z), dot(normal, subtract(origin, triangle[0]))];
}

function meetsPlane([x, y, z, d]: Plane, [lo, hi]: Bounds) {
  const low = x * (x < 0 ? hi[0] : lo[0]) + y * (y < 0 ? hi[1] : lo[1]) + z * (z < 0 ? hi[2] : lo[2]) + d;
  const high = x * (x < 0 ? lo[0] : hi[0]) + y * (y < 0 ? lo[1] : hi[1]) + z * (z < 0 ? lo[2] : hi[2]) + d;
  return low <= PLANE_DISTANCE_MM && high >= -PLANE_DISTANCE_MM;
}

function nearPlane([x, y, z, d]: Plane, points: Float32Array, at: number) {
  return (
    Math.abs(x * (points[at] ?? NaN) + y * (points[at + 1] ?? NaN) + z * (points[at + 2] ?? NaN) + d) <=
    PLANE_DISTANCE_MM
  );
}

function planeEdge({ points, triangles }: Geometry, plane: Plane, corner: number) {
  const a = cornerOffset(triangles, corner);
  const b = cornerOffset(triangles, corner + 1);
  const c = cornerOffset(triangles, corner + 2);
  const p = nearPlane(plane, points, a);
  const q = nearPlane(plane, points, b);
  const r = nearPlane(plane, points, c);
  return Number(p) + Number(q) + Number(r) >= 2 ? [a / 3, b / 3, c / 3] : undefined;
}

function* candidateCorners(geometry: Geometry, plane: Plane) {
  const chunks = chunksFor(geometry);
  if (!chunks) return;
  for (const [index, bounds] of chunks.chunks.entries()) {
    if (!meetsPlane(plane, bounds)) continue;
    const start = index * CHUNK_CORNERS;
    const end = Math.min(start + CHUNK_CORNERS, chunks.end);
    for (let at = start; at < end; at += 3) yield at;
  }
}

/** Keep triangles on the picked plane and their true edge neighbors. An edge
 * joining the face to a curved wall must stay visible to the topology check.
 * Reuse original vertex bytes and only allocate topology for the bounded subset. */
export function planeTopology(body: ViewBody, corners: readonly number[], limit: number) {
  const { geometry } = body;
  const corner = corners[0];
  if (corner === undefined) return;
  const plane = pickedPlane(body, corner);
  if (!plane) return;
  const indices: number[] = [];
  const picked: number[] = [];
  const wanted = new Set(corners);
  for (const at of candidateCorners(geometry, plane)) {
    const edge = planeEdge(geometry, plane, at);
    if (!edge) continue;
    if (indices.length >= 3 * limit) return "limit" as const;
    if (wanted.has(at)) picked.push(indices.length);
    indices.push(...edge);
  }
  if (picked.length !== wanted.size) return;
  return {
    body: { ...body, geometry: { points: geometry.points, triangles: new Uint32Array(indices) } },
    corners: picked,
  };
}
