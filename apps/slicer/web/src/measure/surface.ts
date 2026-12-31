import type { Sight, Vector, ViewBody, ViewportPoint } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import {
  cornerCount,
  cross,
  placeTriangle,
  type Segment,
  type Triangle,
  triangleAt,
  triangleNormal,
} from "./mesh-triangles";
import { type OutlineSegment, planarRegion } from "./planar-region";
import { rimDiameter } from "./rim-circle";
import { type RimLoop, rimLoops } from "./rim-loops";

export interface SurfacePoint {
  readonly position: Vector;
  readonly normal: Vector | null;
}

export interface EdgeFeature {
  readonly kind: "edge";
  readonly ends: Segment;
}

export interface FaceFeature {
  readonly kind: "face";
  readonly normal: Vector;
  readonly triangles: readonly Triangle[];
  readonly outline: readonly Segment[];
}

export interface RimFeature {
  readonly kind: "rim";
  readonly outline: readonly Segment[];
  readonly diameterMm: number;
}

// Count occurrences, not unique meshes: each instance can occlude the others.
const MAX_PICK_TRIANGLES = 100_000;
// A mouse-sized target in CSS pixels, independent of camera zoom and display density.
const EDGE_REACH_PX = 8;
const EDGE_TIE_PX = 1e-6;
// Allow for roundoff when reprojecting the snap on a triangle boundary.
const OCCLUSION_TOLERANCE_MM = 1e-6;

interface MeshHit {
  readonly depth: number;
  readonly body: ViewBody;
  readonly triangle: number;
  readonly points: Triangle;
}

interface SightLine {
  readonly at: Vector;
  readonly toward: Vector;
}

function intersect({ at, toward }: SightLine, [a, b, c]: Triangle): number | null {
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
  return Number.isFinite(depth) ? depth : null;
}

function surfacePoint({ at, toward }: SightLine, { depth, points }: MeshHit): SurfacePoint {
  return {
    position: [at[0] + depth * toward[0], at[1] + depth * toward[1], at[2] + depth * toward[2]],
    normal: triangleNormal(points),
  };
}

type Pixel = Pick<ViewportPoint, "x" | "y">;
type SurfacePick = (sight: Sight, at: Pixel) => SurfacePoint | null;
type PickFeature = (sight: Sight, at: Pixel, kind: "edge" | "face") => EdgeFeature | FaceFeature | null;
type PickRim = (sight: Sight, at: Pixel) => RimFeature | null;

type SurfacePicker =
  | { readonly status: "empty" | "too-dense" }
  | {
      readonly status: "ready";
      readonly pick: SurfacePick;
      readonly pickBody: (sight: Sight, at: Pixel) => ViewBody | undefined;
      readonly pickFeature: PickFeature;
      readonly pickRim: PickRim;
    };

/** Test the actual displayed mesh triangles, not the plate grid or a part's bounding box. */
export function surfacePicker(bodies: readonly ViewBody[]): SurfacePicker {
  const meshes = bodies.filter(({ geometry, visible }) => !geometry.lines && visible !== false);
  const vertices = meshes.reduce((total, { geometry }) => total + cornerCount(geometry), 0);
  if (!vertices) return { status: "empty" };
  if (vertices > 3 * MAX_PICK_TRIANGLES) return { status: "too-dense" };
  const ray = (sight: Sight, { x, y }: Pixel) => ({ at: sight.under(x, y), toward: sight.toward });
  return {
    status: "ready",
    pick: (sight, { x, y }) => {
      const line = ray(sight, { x, y });
      const hit = frontmost(meshes, line);
      return hit && surfacePoint(line, hit);
    },
    pickBody: (sight, at) => frontmost(meshes, ray(sight, at))?.body,
    pickFeature: (sight, at, kind) => pickMeshFeature(meshes, sight, at, kind),
    pickRim: (sight, at) => pickRim(meshes, sight, at),
  };
}

function frontmost(meshes: readonly ViewBody[], line: SightLine, coincident?: MeshHit[]): MeshHit | null {
  let nearest: MeshHit | null = null;
  for (const body of meshes) {
    const { geometry, transform } = body;
    const end = cornerCount(geometry);
    for (let i = 0; i < end; i += 3) {
      const points = placeTriangle(triangleAt(geometry, i), transform);
      const depth = intersect(line, points);
      // An orthographic sight line starts on the target plane, which can be behind or ahead of the hit.
      // Greater signed depth is closer to the viewer, including when both depths are negative.
      const best = nearest?.depth ?? -Infinity;
      if (depth === null || depth < best) continue;
      if (coincident && depth > best) coincident.length = 0;
      nearest = { depth, body, triangle: i / 3, points };
      coincident?.push(nearest);
    }
  }
  return nearest;
}

function pickMeshFeature(
  meshes: readonly ViewBody[],
  sight: Sight,
  at: Pixel,
  kind: "edge" | "face",
): EdgeFeature | FaceFeature | null {
  const picked = regionAtCursor(meshes, sight, at);
  if (!picked) return null;
  const { region, coincident } = picked;
  const snap = kind === "edge" ? nearestEdge(sight, at, region.outline) : null;
  // An exact click on a crease may hit both incident triangles, but not an unrelated patch.
  if (coincident.some(({ triangle }) => !region.members.has(triangle) && triangle !== snap?.neighbor)) return null;
  if (kind === "edge") return snap && visibleEdge(meshes, sight, snap);
  return {
    kind: "face",
    normal: region.normal,
    triangles: region.triangles,
    outline: region.outline.map(({ ends }) => ends),
  };
}

function regionAtCursor(meshes: readonly ViewBody[], sight: Sight, { x, y }: Pixel) {
  const coincident: MeshHit[] = [];
  const hit = frontmost(meshes, { at: sight.under(x, y), toward: sight.toward }, coincident);
  if (!hit || coincident.some(({ body }) => body !== hit.body)) return null;
  const region = planarRegion(hit.body, hit.triangle);
  return region && { region, coincident };
}

function pickRim(meshes: readonly ViewBody[], sight: Sight, at: Pixel): RimFeature | null {
  const picked = regionAtCursor(meshes, sight, at);
  if (!picked) return null;
  const { region, coincident } = picked;
  const rim = nearestLoop(sight, at, rimLoops(region.outline));
  if (!rim || !visibleEdge(meshes, sight, rim.snap)) return null;
  if (coincident.some(({ triangle }) => !region.members.has(triangle) && triangle !== rim.snap.neighbor)) return null;
  const diameterMm = rimDiameter(rim.loop.vertices, region.normal);
  return diameterMm === null ? null : { kind: "rim", outline: rim.loop.segments.map(({ ends }) => ends), diameterMm };
}

interface EdgeSnap {
  readonly ends: Segment;
  readonly neighbor: number | null;
  readonly screen: Vector;
  readonly distance: number;
}

function projectEdge(sight: Sight, at: Pixel, { ends, neighbor }: OutlineSegment): EdgeSnap | null {
  const [x, y, depth] = sight.place(ends[0]);
  const [across, down, back] = subtract(sight.place(ends[1]), [x, y, depth]);
  const lengthSquared = across * across + down * down;
  if (lengthSquared === 0) return null;
  const along = Math.max(0, Math.min(1, ((at.x - x) * across + (at.y - y) * down) / lengthSquared));
  const screen: Vector = [x + along * across, y + along * down, depth + along * back];
  return { ends, neighbor, screen, distance: Math.hypot(at.x - screen[0], at.y - screen[1]) };
}

function closestEdge(sight: Sight, at: Pixel, outline: readonly OutlineSegment[]) {
  let nearest: EdgeSnap | null = null;
  let tied = false;
  for (const edge of outline) {
    if (!edge.sharp) continue;
    const snap = withinReach(projectEdge(sight, at, edge));
    if (!snap) continue;
    const improvement = (nearest?.distance ?? Infinity) - snap.distance;
    if (Math.abs(improvement) <= EDGE_TIE_PX) tied = true;
    else if (improvement > 0) {
      nearest = snap;
      tied = false;
    }
  }
  return { nearest, tied };
}

function nearestEdge(sight: Sight, at: Pixel, outline: readonly OutlineSegment[]) {
  const { nearest, tied } = closestEdge(sight, at, outline);
  return tied ? null : nearest;
}

function nearestLoop(sight: Sight, at: Pixel, loops: readonly RimLoop[]) {
  let best: { loop: RimLoop; snap: EdgeSnap } | undefined;
  let second = Infinity;
  for (const loop of loops) {
    // At a vertex two equally close segments of one rim are still one candidate.
    const { nearest: snap } = closestEdge(sight, at, loop.segments);
    if (!snap) continue;
    const distance = best?.snap.distance ?? Infinity;
    if (snap.distance < distance) {
      second = distance;
      best = { loop, snap };
    } else second = Math.min(second, snap.distance);
  }
  return best && second - best.snap.distance > EDGE_TIE_PX ? best : undefined;
}

const withinReach = (snap: EdgeSnap | null) => (snap && snap.distance <= EDGE_REACH_PX ? snap : null);

function visibleEdge(
  meshes: readonly ViewBody[],
  sight: Sight,
  { ends, screen: [x, y, depth] }: EdgeSnap,
): EdgeFeature | null {
  // Test at the snap, not just at the cursor. Do not retry farther candidates:
  // at most one additional full-scene ray fits the bounded click workflow.
  const blocker = frontmost(meshes, { at: sight.under(x, y), toward: sight.toward });
  return blocker && blocker.depth > depth + OCCLUSION_TOLERANCE_MM ? null : { kind: "edge", ends };
}
