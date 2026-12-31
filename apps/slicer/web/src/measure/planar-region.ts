import type { Transform, Vector, ViewBody } from "@prism3d/shared/viewport";
import { dot, place, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { type MeshEdge, type MeshTopology, topologyOf } from "./mesh-topology";
import { cross, placeTriangle, type Segment, type Triangle, triangleNormal } from "./mesh-triangles";

// Allow Float32 tessellation noise, not a gradually changing surface. Measure in placed millimetres.
export const PLANE_DISTANCE_MM = 0.0001;
const PLANE_ANGLE_SINE = 0.0001;
// Do not offer the shallow joins of a tessellated curve as sharp mesh edges.
const CREASE_COSINE = Math.cos((5 * Math.PI) / 180);

interface PlaneTriangle {
  readonly points: Triangle;
  readonly normal: Vector;
  readonly edges: readonly MeshEdge[];
}

export interface OutlineSegment {
  readonly ends: Segment;
  readonly sharp: boolean;
  readonly neighbor: number | null;
}

interface Region {
  readonly normal: Vector;
  readonly triangles: readonly Triangle[];
  readonly outline: readonly OutlineSegment[];
  readonly members: ReadonlySet<number>;
}

interface OutlineJoin {
  readonly kind: "outline";
  readonly neighbor: number | null;
  readonly sharp: boolean;
}

type Join = { readonly kind: "ambiguous" } | { readonly kind: "flat"; readonly neighbor: number } | OutlineJoin;
type ReadTriangle = (index: number) => PlaneTriangle | null;

function onPlane(reference: PlaneTriangle, candidate: PlaneTriangle) {
  const {
    normal,
    points: [origin],
  } = reference;
  return (
    Math.hypot(...cross(normal, candidate.normal)) <= PLANE_ANGLE_SINE &&
    candidate.points.every((point) => Math.abs(dot(normal, subtract(point, origin))) <= PLANE_DISTANCE_MM)
  );
}

const coplanar = (a: PlaneTriangle, b: PlaneTriangle) => onPlane(a, b) && onPlane(b, a);

function joinAcross({ sides: [a, b] }: MeshEdge, index: number, triangle: PlaneTriangle, read: ReadTriangle): Join {
  if (!a || !b) return { kind: "outline", neighbor: null, sharp: true };
  const { triangle: neighbor } = a.triangle === index ? b : a;
  const next = read(neighbor);
  if (!next) return { kind: "ambiguous" };
  // Orient both normals as for consistent winding along this edge. If nearly coplanar
  // triangles turn back instead of continuing across the edge, they overlap.
  const turn = dot(triangle.normal, next.normal) * (a.forward === b.forward ? -1 : 1);
  if (coplanar(triangle, next)) {
    return turn > 0 ? { kind: "flat", neighbor } : { kind: "ambiguous" };
  }
  return { kind: "outline", neighbor, sharp: turn <= CREASE_COSINE };
}

function worldOutline(
  joins: ReadonlyMap<MeshEdge, OutlineJoin>,
  members: ReadonlySet<number>,
  transform?: Transform,
): OutlineSegment[] | null {
  const degree = new Map<Vector, number>();
  const outline: OutlineSegment[] = [];
  for (const [edge, { neighbor, sharp }] of joins) {
    if (neighbor !== null && members.has(neighbor)) continue;
    const [a, b] = edge.ends;
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
    outline.push({ ends: transform ? [place(a, transform), place(b, transform)] : [a, b], sharp, neighbor });
  }
  // All boundary vertices must belong to closed, unbranched loops (outer edges and holes alike).
  return outline.length > 0 && [...degree.values()].every((count) => count === 2) ? outline : null;
}

function triangleReader(topology: MeshTopology, transform?: Transform): ReadTriangle {
  const placed = new Map<number, PlaneTriangle>();
  return (index) => {
    const cached = placed.get(index);
    if (cached) return cached;
    const triangle = topology[index];
    if (!triangle) return null;
    const points = placeTriangle(triangle.points, transform);
    const normal = triangleNormal(points);
    if (!normal) return null;
    const result = { points, normal, edges: triangle.edges };
    placed.set(index, result);
    return result;
  };
}

function connectedPatch(read: ReadTriangle, hit: number) {
  const members = new Set([hit]);
  const joins = new Map<MeshEdge, OutlineJoin>();
  const visited = new Set<MeshEdge>();
  let anchor = hit;
  // Set iteration also visits members added during the walk. Each mesh edge is considered once.
  for (const index of members) {
    const triangle = read(index);
    if (!triangle) return null;
    anchor = Math.min(anchor, index);
    for (const edge of triangle.edges) {
      if (visited.has(edge)) continue;
      visited.add(edge);
      const join = joinAcross(edge, index, triangle, read);
      if (join.kind === "ambiguous") return null;
      if (join.kind === "flat") members.add(join.neighbor);
      else joins.set(edge, join);
    }
  }
  return { members, joins, anchor };
}

export function planarRegion({ geometry, transform }: ViewBody, hit: number): Region | null {
  const topology = topologyOf(geometry);
  if (!topology) return null;
  const read = triangleReader(topology, transform);
  const patch = connectedPatch(read, hit);
  if (!patch) return null;
  const { members, joins, anchor } = patch;
  const reference = read(anchor);
  if (!reference) return null;
  const triangles: Triangle[] = [];
  for (const index of members) {
    const triangle = read(index);
    // Pairwise tolerance finds the entire connected patch; a stable anchor rejects drift
    // instead of returning a different, truncated face depending on which triangle was clicked.
    if (!triangle || !onPlane(reference, triangle)) return null;
    triangles.push(triangle.points);
  }
  const outline = worldOutline(joins, members, transform);
  return outline && { normal: reference.normal, triangles, outline, members };
}
