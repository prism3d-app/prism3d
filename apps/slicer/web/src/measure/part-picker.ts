import type { Geometry, Sight, Transform, ViewBody, ViewportPoint } from "@prism3d/shared/viewport";
import { IDENTITY, place, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { correctedBounds, invertPlacement } from "../placement/affine";
import { CHUNK_CORNERS, chunksFor, reachesBox } from "./mesh-chunks";
import { intersectTriangle, type SightLine } from "./mesh-intersection";
import { cornerOffset } from "./mesh-triangles";

type Vertex = [number, number, number];
type TriangleBuffer = readonly [Vertex, Vertex, Vertex];
type DepthTest = (line: SightLine, best: number, scratch: TriangleBuffer) => number | undefined;

/** Pick the frontmost visible mesh in a draw snapshot, independently of Measure's topology budget. */
export function partPicker(bodies: readonly ViewBody[]) {
  const meshes: { readonly body: ViewBody; readonly depth: DepthTest }[] = [];
  for (const body of bodies) {
    if (body.geometry.lines || body.visible === false) continue;
    const depth = meshDepth(body);
    if (depth) meshes.push({ body, depth });
  }
  return (sight: Sight, { x, y }: Pick<ViewportPoint, "x" | "y">): ViewBody | undefined => {
    const line = { at: sight.under(x, y), toward: sight.toward };
    const scratch: TriangleBuffer = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    let front: ViewBody | undefined;
    let best = -Infinity;
    for (const { body, depth } of meshes) {
      const hit = depth(line, best, scratch);
      // The opaque viewport draws later bodies over earlier ones at equal depth.
      if (hit === undefined) continue;
      best = hit;
      front = body;
    }
    return front;
  };
}

function meshDepth({ geometry, transform }: ViewBody): DepthTest | undefined {
  const mesh = chunksFor(geometry);
  if (!mesh) return;
  const inMesh: DepthTest = (line, best, scratch) => {
    if (!reachesBox(line, mesh.bounds, best)) return;
    if (mesh.chunks.length === 1) return scan(geometry, line, best, scratch, 0, mesh.end);
    let nearest: number | undefined;
    let start = 0;
    for (const box of mesh.chunks) {
      const end = Math.min(start + CHUNK_CORNERS, mesh.end);
      const from = nearest ?? best;
      if (reachesBox(line, box, from)) nearest = scan(geometry, line, from, scratch, start, end) ?? nearest;
      start = end;
    }
    return nearest;
  };
  if (!transform) return inMesh;
  const [a, b, c, origin] = transform;
  const inverse = invertPlacement([a, b, c, IDENTITY[3]]);
  if (inverse?.every((column) => column.every(Number.isFinite))) {
    // Do not normalize the local direction: the parameter must stay in world units across copies.
    return ({ at, toward }, best, scratch) =>
      inMesh({ at: place(subtract(at, origin), inverse), toward: place(toward, inverse) }, best, scratch);
  }
  // The renderer also accepts singular placements (e.g. flattened meshes). Their triangles can
  // still have area in world space, so use a world box and test the placed triangles.
  const bounds = correctedBounds(mesh.bounds, transform);
  return (line, best, scratch) =>
    bounds && reachesBox(line, bounds, best) ? scan(geometry, line, best, scratch, 0, mesh.end, transform) : undefined;
}

function scan(
  { points, triangles }: Geometry,
  line: SightLine,
  from: number,
  scratch: TriangleBuffer,
  start: number,
  end: number,
  transform?: Transform,
): number | undefined {
  let nearest: number | undefined;
  for (let i = start; i < end; i += 3) {
    readVertex(points, cornerOffset(triangles, i), scratch[0], transform);
    readVertex(points, cornerOffset(triangles, i + 1), scratch[1], transform);
    readVertex(points, cornerOffset(triangles, i + 2), scratch[2], transform);
    const depth = intersectTriangle(line, scratch);
    if (depth !== null && depth >= (nearest ?? from)) nearest = depth;
  }
  return nearest;
}

function readVertex(points: Float32Array, offset: number, out: Vertex, transform?: Transform) {
  const x = points[offset] ?? NaN;
  const y = points[offset + 1] ?? NaN;
  const z = points[offset + 2] ?? NaN;
  if (!transform) {
    out[0] = x;
    out[1] = y;
    out[2] = z;
    return;
  }
  const [a, b, c, origin] = transform;
  out[0] = origin[0] + x * a[0] + y * b[0] + z * c[0];
  out[1] = origin[1] + x * a[1] + y * b[1] + z * c[1];
  out[2] = origin[2] + x * a[2] + y * b[2] + z * c[2];
}
