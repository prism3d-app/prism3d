import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { type Segment, type Triangle, triangleNormal } from "../measure/mesh-triangles";
import { eachEdge, edgeKey, emptyHull, type HullFace, type HullModel, type HullTri, OUTSIDE_MM } from "./hull-model";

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

function adjacency(faces: readonly HullTri[]) {
  const edges = new Map<string, number[]>();
  faces.forEach((face, index) => {
    if (face.dead) return;
    eachEdge(face, (u, v) => {
      const key = edgeKey(u, v);
      const list = edges.get(key);
      if (list) list.push(index);
      else edges.set(key, [index]);
    });
  });
  return edges;
}

function inFront(face: HullTri | undefined, at: Vector) {
  return face !== undefined && dot(face.n, at) - face.d > OUTSIDE_MM;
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

function visibleFrom(points: readonly Vector[], faces: readonly HullTri[], start: number, point: number) {
  const edges = adjacency(faces);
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

function assign(points: readonly Vector[], faces: HullTri[], indices: readonly number[], targets: readonly number[]) {
  for (const index of indices) {
    const point = points[index];
    if (!point) continue;
    const id = targets.find((candidate) => {
      const face = faces[candidate];
      return face !== undefined && !face.dead && dot(face.n, point) - face.d > OUTSIDE_MM;
    });
    if (id !== undefined) faces[id]?.outside.push(index);
  }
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

function retire(faces: readonly HullTri[], visible: readonly number[], point: number) {
  const orphans = new Set<number>();
  for (const id of visible) {
    for (const index of faces[id]?.outside ?? []) if (index !== point) orphans.add(index);
    const dead = faces[id];
    if (dead) dead.dead = true;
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
  for (let guard = points.length; guard > 0; guard--) {
    const start = faces.findIndex((face) => !face.dead && face.outside.length > 0);
    const face = faces[start];
    if (!face) return;
    const point = farthest(points, face);
    const visible = visibleFrom(points, faces, start, point);
    assign(points, faces, [...retire(faces, visible, point)], grow(points, faces, point, visible, interior));
  }
}

function coplanar(a: HullTri, b: HullTri, points: readonly Vector[]) {
  const origin = points[a.v[0]];
  if (!origin || Math.abs(dot(a.n, b.n)) < 1 - 1e-8) return false;
  return b.v.every((index) => {
    const point = points[index];
    return point !== undefined && Math.abs(dot(a.n, subtract(point, origin))) <= OUTSIDE_MM;
  });
}

function rememberTriangle(face: HullTri, points: readonly Vector[], triangles: Triangle[]) {
  const [a, b, c] = face.v;
  const pa = points[a];
  const pb = points[b];
  const pc = points[c];
  if (pa && pb && pc) triangles.push([pa, pb, pc]);
}

function rememberBoundary(
  face: HullTri,
  points: readonly Vector[],
  edges: Map<string, number[]>,
  member: ReadonlySet<number>,
  outline: Segment[],
) {
  eachEdge(face, (u, v) => {
    const alone = (edges.get(edgeKey(u, v)) ?? []).filter((other) => member.has(other)).length === 1;
    const pu = points[u];
    const pv = points[v];
    if (alone && pu && pv) outline.push([pu, pv]);
  });
}

function faceOf(
  ids: readonly number[],
  faces: readonly HullTri[],
  points: readonly Vector[],
  edges: Map<string, number[]>,
) {
  const member = new Set(ids);
  const triangles: Triangle[] = [];
  const outline: Segment[] = [];
  for (const id of ids) {
    const face = faces[id];
    if (!face) continue;
    rememberTriangle(face, points, triangles);
    rememberBoundary(face, points, edges, member, outline);
  }
  return { triangles, outline };
}

function join(parent: Map<number, number>, find: (id: number) => number, left: number, right: number) {
  const ra = find(left);
  const rb = find(right);
  if (ra !== rb) parent.set(rb, ra);
}

function sharedPair(ids: readonly number[], faces: readonly HullTri[]) {
  const [i, j] = ids;
  if (ids.length !== 2 || i === undefined || j === undefined) return;
  const left = faces[i];
  const right = faces[j];
  if (!left || !right) return;
  return { i, j, left, right };
}

function uniteCoplanar(
  edges: Map<string, number[]>,
  faces: readonly HullTri[],
  points: readonly Vector[],
  parent: Map<number, number>,
  find: (id: number) => number,
) {
  for (const ids of edges.values()) {
    const pair = sharedPair(ids, faces);
    if (pair && coplanar(pair.left, pair.right, points)) join(parent, find, pair.i, pair.j);
  }
}

function grouped(faces: readonly HullTri[], points: readonly Vector[]): HullFace[] {
  const alive = faces.flatMap((face, index) => (face.dead ? [] : [index]));
  const edges = adjacency(faces);
  const parent = new Map<number, number>();
  const find = (id: number): number => {
    const next = parent.get(id) ?? id;
    if (next === id) return id;
    const root = find(next);
    parent.set(id, root);
    return root;
  };
  uniteCoplanar(edges, faces, points, parent, find);
  const groups = new Map<number, number[]>();
  for (const id of alive) {
    const root = find(id);
    const list = groups.get(root);
    if (list) list.push(id);
    else groups.set(root, [id]);
  }
  return [...groups.values()].map((ids) => faceOf(ids, faces, points, edges));
}

function modelOf(faces: readonly HullFace[]): HullModel {
  const seen = new Set<string>();
  const edges: Segment[] = [];
  for (const face of faces) {
    for (const [a, b] of face.outline) {
      const ka = a.join(",");
      const kb = b.join(",");
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([a, b]);
    }
  }
  return { faces, edges };
}

export function volumeHull(points: readonly Vector[], ids: readonly [number, number, number, number]) {
  const seeded = seedFaces(points, ids);
  if (!seeded) return emptyHull;
  const rest = points.flatMap((_, index) => (ids.includes(index) ? [] : [index]));
  assign(points, seeded.faces, rest, [0, 1, 2, 3]);
  expand(points, seeded.faces, seeded.interior);
  return modelOf(grouped(seeded.faces, points).filter((face) => face.triangles.length > 0));
}
