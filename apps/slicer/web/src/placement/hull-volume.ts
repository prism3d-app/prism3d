import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { triangleNormal } from "../measure/mesh-triangles";
import { assemble } from "./hull-group";
import { eachEdge, edgeKey, emptyHull, type HullTri, OUTSIDE_MM } from "./hull-model";

/** Horizon tests use a tighter gap than seating, so a slightly proud vertex still splits the hull. */
const VISIBLE_MM = 1e-8;

function triOf(points: readonly Vector[], a: number, b: number, c: number): HullTri | undefined {
  const pa = points[a];
  const pb = points[b];
  const pc = points[c];
  const normal = pa && pb && pc ? triangleNormal([pa, pb, pc]) : null;
  if (!normal || !pa) return;
  return { v: [a, b, c], n: normal, d: dot(normal, pa), outside: [], dead: false };
}

function outward(points: readonly Vector[], a: number, b: number, c: number, interior: Vector) {
  const tri = triOf(points, a, b, c);
  const origin = points[a];
  if (!tri || !origin || dot(tri.n, subtract(interior, origin)) <= 0) return tri;
  return triOf(points, a, c, b);
}

function centroid(points: readonly Vector[], ids: readonly number[]): Vector {
  const sum = ids.reduce<Vector>(
    (at, id) => {
      const point = points[id];
      return point ? [at[0] + point[0], at[1] + point[1], at[2] + point[2]] : at;
    },
    [0, 0, 0],
  );
  const scale = ids.length || 1;
  return [sum[0] / scale, sum[1] / scale, sum[2] / scale];
}

function seedFaces(points: readonly Vector[], ids: readonly [number, number, number, number]) {
  const [a, b, c, d] = ids;
  const interior = centroid(points, ids);
  const faces = [
    outward(points, a, b, c, interior),
    outward(points, a, c, d, interior),
    outward(points, a, d, b, interior),
    outward(points, b, d, c, interior),
  ].filter((face): face is HullTri => face !== undefined);
  return faces.length === 4 ? { faces, interior } : undefined;
}

function inFront(face: HullTri | undefined, at: Vector) {
  return face !== undefined && dot(face.n, at) - face.d > VISIBLE_MM;
}

function link(edges: Map<string, number[]>, face: HullTri, index: number, add: boolean) {
  eachEdge(face, (u, v) => {
    const key = edgeKey(u, v);
    const list = edges.get(key) ?? [];
    if (!add) {
      const at = list.indexOf(index);
      if (at >= 0) list.splice(at, 1);
      return;
    }
    list.push(index);
    edges.set(key, list);
  });
}

function reveal(
  faces: readonly HullTri[],
  edges: Map<string, number[]>,
  seen: Set<number>,
  stack: number[],
  at: Vector,
  u: number,
  v: number,
) {
  for (const next of edges.get(edgeKey(u, v)) ?? []) {
    if (seen.has(next) || !inFront(faces[next], at)) continue;
    seen.add(next);
    stack.push(next);
  }
}

function visibleFrom(
  points: readonly Vector[],
  faces: readonly HullTri[],
  edges: Map<string, number[]>,
  start: number,
  point: number,
) {
  const at = points[point];
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length && at) {
    const face = faces[stack.pop() ?? -1];
    if (face) eachEdge(face, (u, v) => reveal(faces, edges, seen, stack, at, u, v));
  }
  return [...seen];
}

function horizon(faces: readonly HullTri[], visible: readonly number[]) {
  const directed = new Set<string>();
  for (const id of visible) {
    const face = faces[id];
    if (face) eachEdge(face, (u, v) => directed.add(`${u}>${v}`));
  }
  const edges: [number, number][] = [];
  for (const id of visible) {
    const face = faces[id];
    if (!face) continue;
    eachEdge(face, (u, v) => {
      if (!directed.has(`${v}>${u}`)) edges.push([u, v]);
    });
  }
  return edges;
}

function assign(points: readonly Vector[], faces: HullTri[], indices: Iterable<number>, targets: readonly number[]) {
  const queued: number[] = [];
  for (const index of indices) {
    const point = points[index];
    if (!point) continue;
    const id = targets.find((candidate) => {
      const face = faces[candidate];
      return face !== undefined && !face.dead && dot(face.n, point) - face.d > OUTSIDE_MM;
    });
    const face = id === undefined ? undefined : faces[id];
    if (!face || id === undefined) continue;
    if (!face.outside.length) queued.push(id);
    face.outside.push(index);
  }
  return queued;
}

function farthest(points: readonly Vector[], face: HullTri) {
  return face.outside.reduce((best, index) => {
    const point = points[index];
    const winner = points[best];
    if (!point || !winner) return best;
    const gap = dot(face.n, point) - face.d;
    const lead = dot(face.n, winner) - face.d;
    return gap > lead || (gap === lead && index < best) ? index : best;
  }, face.outside[0] ?? 0);
}

function retire(faces: readonly HullTri[], edges: Map<string, number[]>, visible: readonly number[], point: number) {
  const orphans = new Set<number>();
  for (const id of visible) {
    for (const index of faces[id]?.outside ?? []) if (index !== point) orphans.add(index);
    const dead = faces[id];
    if (!dead || dead.dead) continue;
    link(edges, dead, id, false);
    dead.dead = true;
  }
  return orphans;
}

function grow(
  points: readonly Vector[],
  faces: HullTri[],
  point: number,
  visible: readonly number[],
  interior: Vector,
) {
  const created: number[] = [];
  for (const [a, b] of horizon(faces, visible)) {
    const tri = outward(points, a, b, point, interior);
    if (!tri) continue;
    faces.push(tri);
    created.push(faces.length - 1);
  }
  return created;
}

function expand(points: readonly Vector[], faces: HullTri[], interior: Vector) {
  const edges = new Map<string, number[]>();
  const pending: number[] = [];
  faces.forEach((face, index) => {
    if (face.dead) return;
    link(edges, face, index, true);
    if (face.outside.length) pending.push(index);
  });
  for (let guard = points.length; pending.length && guard > 0; guard--) {
    const start = pending.pop();
    const face = start === undefined ? undefined : faces[start];
    if (start === undefined || !face || face.dead || !face.outside.length) continue;
    const point = farthest(points, face);
    const visible = visibleFrom(points, faces, edges, start, point);
    const created = grow(points, faces, point, visible, interior);
    for (const id of created) {
      const tri = faces[id];
      if (tri) link(edges, tri, id, true);
    }
    pending.push(...assign(points, faces, retire(faces, edges, visible, point), created));
  }
}

export function volumeHull(points: readonly Vector[], ids: readonly [number, number, number, number]) {
  const seeded = seedFaces(points, ids);
  if (!seeded) return emptyHull;
  const rest = points.flatMap((_, index) => (ids.includes(index) ? [] : [index]));
  assign(points, seeded.faces, rest, [0, 1, 2, 3]);
  expand(points, seeded.faces, seeded.interior);
  return assemble(points, seeded.faces);
}
