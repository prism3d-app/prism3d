import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import type { Segment, Triangle } from "../measure/mesh-triangles";
import { eachEdge, edgeKey, type HullFace, type HullModel, type HullTri } from "./hull-model";

export function adjacency(faces: readonly HullTri[]) {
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

// Five degrees, and a quarter of a millimetre off the plane. A tessellated flat wall is one surface.
const SAME_FACE = 0.996;
const FLAT_MM = 0.25;

function coplanar(a: HullTri, b: HullTri, points: readonly Vector[]) {
  const origin = points[a.v[0]];
  if (!origin || dot(a.n, b.n) < SAME_FACE) return false;
  return b.v.every((index) => {
    const point = points[index];
    return point !== undefined && Math.abs(dot(a.n, subtract(point, origin))) <= FLAT_MM;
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

/** Merge coplanar hull triangles into the faces a person can pick. */
export function assemble(points: readonly Vector[], faces: readonly HullTri[]) {
  return modelOf(grouped(faces, points).filter((face) => face.triangles.length > 0));
}
