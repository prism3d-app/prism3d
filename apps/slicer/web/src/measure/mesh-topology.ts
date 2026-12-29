import type { Geometry, Vector } from "@prism3d/shared/viewport";
import { cornerCount, type Segment, type Triangle, triangleAt } from "./mesh-triangles";

interface Vertex {
  readonly point: Vector;
  readonly id: number;
}

interface Side {
  readonly triangle: number;
  readonly forward: boolean;
}

export interface MeshEdge {
  readonly ends: Segment;
  readonly sides: readonly Side[];
}

interface MeshTriangle {
  readonly points: Triangle;
  readonly edges: readonly [MeshEdge, MeshEdge, MeshEdge];
}

export type MeshTopology = readonly MeshTriangle[];
type EdgeTable = Map<string, { readonly ends: Segment; readonly sides: Side[] }>;

// Draw geometry is immutable and shared by occurrences. Cache failures too, without retaining removed meshes.
const topologyCache = new WeakMap<Geometry, MeshTopology | null>();

export function topologyOf(geometry: Geometry): MeshTopology | null {
  const cached = topologyCache.get(geometry);
  if (cached !== undefined) return cached;
  const topology = buildTopology(geometry);
  topologyCache.set(geometry, topology);
  return topology;
}

function weld(vertices: Map<string, Vertex>, point: Vector): Vertex {
  // Number's round-trip decimal string keeps distinct Float32 values distinct, except geometric ±0.
  const key = point.join(",");
  const vertex = vertices.get(key);
  if (vertex) return vertex;
  const created = { point, id: vertices.size };
  vertices.set(key, created);
  return created;
}

function joinEdge(edges: EdgeTable, from: Vertex, to: Vertex, triangle: number): MeshEdge | null {
  const forward = from.id < to.id;
  const [a, b] = forward ? [from, to] : [to, from];
  const key = `${a.id},${b.id}`;
  const side = { triangle, forward };
  const edge = edges.get(key);
  if (edge) {
    if (edge.sides.length === 2) return null;
    edge.sides.push(side);
    return edge;
  }
  const created: { ends: Segment; sides: Side[] } = { ends: [a.point, b.point], sides: [side] };
  edges.set(key, created);
  return created;
}

// Only called on a feature click after the picker has bounded the number of corners.
function joinedTriangle(points: Triangle, index: number, vertices: Map<string, Vertex>, edges: EdgeTable) {
  if (!points.every((point) => point.every(Number.isFinite))) return null;
  const first = weld(vertices, points[0]);
  const second = weld(vertices, points[1]);
  const third = weld(vertices, points[2]);
  if (new Set([first, second, third]).size !== 3) return null;
  const ab = joinEdge(edges, first, second, index);
  const bc = joinEdge(edges, second, third, index);
  const ca = joinEdge(edges, third, first, index);
  // A third incident triangle leaves no unambiguous face/crease across the edge.
  return ab && bc && ca
    ? ({ points: [first.point, second.point, third.point], edges: [ab, bc, ca] } satisfies MeshTriangle)
    : null;
}

function buildTopology(geometry: Geometry): MeshTopology | null {
  const count = cornerCount(geometry);
  if (count % 3 !== 0) return null;
  const vertices = new Map<string, Vertex>();
  const edges: EdgeTable = new Map();
  const triangles: MeshTriangle[] = [];
  for (let i = 0; i < count; i += 3) {
    const triangle = joinedTriangle(triangleAt(geometry, i), triangles.length, vertices, edges);
    if (!triangle) return null;
    triangles.push(triangle);
  }
  return triangles;
}
