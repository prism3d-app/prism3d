import type { Mesh } from "@prism3d/shared/cad/result";
import type { Sight, Vector } from "@prism3d/shared/viewport";
import { pointAt, type Side } from "./geometry";
import type { Parts } from "./parts";

/** Triangles looked at together. Neighbors in the list lie close together, so most groups are passed by at once. */
const GROUP = 128;

/** Some triangles of one face, and the box around them. */
interface Group {
  readonly face: number;
  readonly first: number;
  readonly end: number;
  readonly box: Float64Array;
}

function boxAround({ points, triangles }: Mesh, first: number, end: number) {
  const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  for (let corner = first * 3; corner < end * 3; corner += 1) {
    const point = (triangles[corner] ?? 0) * 3;
    for (let axis = 0; axis < 3; axis += 1) {
      const value = points[point + axis] ?? 0;
      box[axis] = Math.min(box[axis] ?? value, value);
      box[axis + 3] = Math.max(box[axis + 3] ?? value, value);
    }
  }
  return box;
}

const known = new WeakMap<Mesh, readonly Group[]>();
const unlabelled = new WeakMap<Mesh, readonly Group[]>();

/** Worked out when a body is first pointed at, and kept as long as its drawing. */
function groupsOf(mesh: Mesh, faces: Parts["faces"] | undefined) {
  const cache = faces ? known : unlabelled;
  const before = cache.get(mesh);
  if (before) return before;
  const groups: Group[] = [];
  for (const { face, first, count } of faces ?? [{ face: 0, first: 0, count: mesh.triangles.length / 3 }]) {
    for (let from = first; from < first + count; from += GROUP) {
      const end = Math.min(from + GROUP, first + count);
      groups.push({ face, first: from, end, box: boxAround(mesh, from, end) });
    }
  }
  cache.set(mesh, groups);
  return groups;
}

/** So that a line through the edge between two triangles meets one of them. */
const SLACK = 1e-9;

/** Whether the endless line through `from` passes through the box. */
function crosses(box: Float64Array, from: Vector, along: Vector) {
  let near = -Infinity;
  let far = Infinity;
  for (const axis of [0, 1, 2] as const) {
    const [low = 0, high = 0] = [box[axis], box[axis + 3]];
    // Along an axis the line has to lie between the sides. A box can be flat.
    if (Math.abs(along[axis]) < 1e-12) {
      if (from[axis] < low - SLACK || from[axis] > high + SLACK) return false;
      continue;
    }
    const [a, b] = [(low - from[axis]) / along[axis], (high - from[axis]) / along[axis]];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far + SLACK;
}

/** How far along the line the triangle is, or undefined when the line misses it. */
function meets(
  { points, triangles }: Mesh,
  triangle: number,
  [ox, oy, oz]: Vector,
  [dx, dy, dz]: Vector,
  section?: Side,
) {
  const a = pointAt(points, (triangles[triangle * 3] ?? 0) * 3);
  const b = pointAt(points, (triangles[triangle * 3 + 1] ?? 0) * 3);
  const c = pointAt(points, (triangles[triangle * 3 + 2] ?? 0) * 3);
  const [ax, ay, az] = a;
  const [ux, uy, uz] = [b[0] - ax, b[1] - ay, b[2] - az];
  const [vx, vy, vz] = [c[0] - ax, c[1] - ay, c[2] - az];
  const [px, py, pz] = [dy * vz - dz * vy, dz * vx - dx * vz, dx * vy - dy * vx];
  const size = ux * px + uy * py + uz * pz;
  // It is seen from its side.
  if (Math.abs(size) < 1e-12) return undefined;
  const [tx, ty, tz] = [ox - ax, oy - ay, oz - az];
  const u = (tx * px + ty * py + tz * pz) / size;
  if (u < -SLACK || u > 1 + SLACK) return undefined;
  const [qx, qy, qz] = [ty * uz - tz * uy, tz * ux - tx * uz, tx * uy - ty * ux];
  const v = (dx * qx + dy * qy + dz * qz) / size;
  if (v < -SLACK || u + v > 1 + SLACK) return undefined;
  if (section) {
    // Interpolate signed distances on the triangle: reconstructing the ray point can nudge a coplanar face outside.
    const inside = (1 - u - v) * section(a) + u * section(b) + v * section(c);
    if (inside < 0) return undefined;
  }
  return (vx * qx + vy * qy + vz * qz) / size;
}

export interface Hit {
  readonly face: number;
  /** Millimetres toward the viewer. */
  readonly depth: number;
}

function visitHits(
  mesh: Mesh,
  faces: Parts["faces"] | undefined,
  sight: Sight,
  x: number,
  y: number,
  hit: (face: number, depth: number) => void,
  section?: Side,
) {
  const from = sight.under(x, y);
  for (const { face, first, end, box } of groupsOf(mesh, faces)) {
    if (!crosses(box, from, sight.toward)) continue;
    for (let triangle = first; triangle < end; triangle += 1) {
      const depth = meets(mesh, triangle, from, sight.toward, section);
      if (depth !== undefined) hit(face, depth);
    }
  }
}

/** The front face of the body at a place on the canvas. */
export function frontAt(
  mesh: Mesh,
  faces: Parts["faces"] | undefined,
  sight: Sight,
  x: number,
  y: number,
  section?: Side,
): Hit | undefined {
  let front: Hit | undefined;
  visitHits(
    mesh,
    faces,
    sight,
    x,
    y,
    (face, depth) => {
      if (depth > (front?.depth ?? -Infinity)) front = { face, depth };
    },
    section,
  );
  return front;
}

/** A curved face can meet the sight line twice, but belongs in the menu only once, at its nearest point. */
export function facesAt(mesh: Mesh, faces: Parts["faces"], sight: Sight, x: number, y: number, section?: Side): Hit[] {
  const nearest = new Map<number, number>();
  visitHits(
    mesh,
    faces,
    sight,
    x,
    y,
    (face, depth) => {
      if (depth > (nearest.get(face) ?? -Infinity)) nearest.set(face, depth);
    },
    section,
  );
  return [...nearest].map(([face, depth]) => ({ face, depth }));
}
