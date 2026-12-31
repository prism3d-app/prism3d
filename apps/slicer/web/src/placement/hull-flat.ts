import type { Vector } from "@prism3d/shared/viewport";
import { dot, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cross, type Segment, type Triangle } from "../measure/mesh-triangles";
import { emptyHull, type HullModel, OUTSIDE_MM } from "./hull-model";

interface FlatPoint {
  readonly i: number;
  readonly u: number;
  readonly v: number;
}

function extremes(points: readonly Vector[]) {
  const best = [0, 0, 0, 0, 0, 0];
  for (let i = 1; i < points.length; i++) {
    const point = points[i];
    if (!point) continue;
    for (const axis of [0, 1, 2] as const) {
      const low = best[axis * 2] ?? 0;
      const high = best[axis * 2 + 1] ?? 0;
      if (point[axis] < (points[low]?.[axis] ?? 0)) best[axis * 2] = i;
      if (point[axis] > (points[high]?.[axis] ?? 0)) best[axis * 2 + 1] = i;
    }
  }
  return best;
}

function farthestPair(points: readonly Vector[]) {
  let a = 0;
  let b = 1;
  let best = -1;
  for (const i of extremes(points)) {
    for (const j of extremes(points)) {
      const pi = points[i];
      const pj = points[j];
      if (!pi || !pj || i === j) continue;
      const gap = subtract(pi, pj);
      const distance = dot(gap, gap);
      if (distance > best || (distance === best && (i < a || (i === a && j < b)))) {
        best = distance;
        a = i;
        b = j;
      }
    }
  }
  return { a, b, apart: best > OUTSIDE_MM * OUTSIDE_MM };
}

function farthestFrom(points: readonly Vector[], score: (index: number) => number) {
  let index = -1;
  let best = OUTSIDE_MM;
  for (let i = 0; i < points.length; i++) {
    const distance = score(i);
    if (distance > best || (Math.abs(distance - best) <= 1e-12 && (index < 0 || i < index))) {
      best = distance;
      index = i;
    }
  }
  return index;
}

function lineDistance(points: readonly Vector[], a: number, b: number, index: number) {
  const pa = points[a];
  const pb = points[b];
  const point = points[index];
  if (!pa || !pb || !point) return 0;
  const along = subtract(pb, pa);
  const width = Math.hypot(...along);
  return width <= OUTSIDE_MM ? 0 : Math.hypot(...cross(along, subtract(point, pa))) / width;
}

/** Four non-coplanar points, or nothing when the set is flat. Index order is deterministic. */
export function simplex(points: readonly Vector[]): readonly [number, number, number, number] | undefined {
  const { a, b, apart } = farthestPair(points);
  if (!apart) return;
  const c = farthestFrom(points, (index) => lineDistance(points, a, b, index));
  const pa = points[a];
  const pb = points[b];
  const pc = c < 0 ? undefined : points[c];
  if (!pa || !pb || !pc) return;
  const normal = cross(subtract(pb, pa), subtract(pc, pa));
  const span = Math.hypot(...normal);
  if (span <= OUTSIDE_MM) return;
  const unit: Vector = [normal[0] / span, normal[1] / span, normal[2] / span];
  const d = farthestFrom(points, (index) => {
    const point = points[index];
    return point ? Math.abs(dot(unit, subtract(point, pa))) : 0;
  });
  return d < 0 ? undefined : [a, b, c, d];
}

function firstEdge(points: readonly Vector[], origin: Vector) {
  for (const next of points.slice(1)) {
    const delta = subtract(next, origin);
    if (Math.hypot(...delta) > OUTSIDE_MM) return delta;
  }
  return;
}

function frameAxes(origin: Vector, normal: Vector) {
  const length = Math.hypot(...normal);
  if (length <= OUTSIDE_MM) return;
  const unit: Vector = [normal[0] / length, normal[1] / length, normal[2] / length];
  const axis: Vector = Math.abs(unit[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const raw = cross(unit, axis);
  const width = Math.hypot(...raw);
  if (width <= OUTSIDE_MM) return;
  const u: Vector = [raw[0] / width, raw[1] / width, raw[2] / width];
  return { origin, u, v: cross(unit, u) };
}

function flatFrame(points: readonly Vector[]) {
  const origin = points[0];
  const edge = origin && firstEdge(points, origin);
  if (!origin || !edge) return;
  for (const next of points.slice(1)) {
    const frame = frameAxes(origin, cross(edge, subtract(next, origin)));
    if (frame) return frame;
  }
  return;
}

function chain(sorted: readonly FlatPoint[], reverse: boolean) {
  const hull: FlatPoint[] = [];
  const order = reverse ? [...sorted].reverse() : sorted;
  for (const point of order) {
    while (hull.length >= 2) {
      const left = hull[hull.length - 2];
      const right = hull[hull.length - 1];
      if (!left || !right) break;
      const turn = (right.u - left.u) * (point.v - left.v) - (right.v - left.v) * (point.u - left.u);
      if (turn > 1e-12) break;
      hull.pop();
    }
    hull.push(point);
  }
  hull.pop();
  return hull;
}

function ringFaces(points: readonly Vector[], ring: readonly number[]): HullModel {
  const first = ring[0];
  const start = first === undefined ? undefined : points[first];
  if (first === undefined || !start) return emptyHull;
  const triangles: Triangle[] = [];
  for (let i = 1; i < ring.length - 1; i++) {
    const b = points[ring[i] ?? -1];
    const c = points[ring[i + 1] ?? -1];
    if (b && c) triangles.push([start, b, c]);
  }
  const outline = ring.flatMap((index, at): Segment[] => {
    const a = points[index];
    const b = points[ring[(at + 1) % ring.length] ?? -1];
    return a && b ? [[a, b]] : [];
  });
  return { faces: [{ triangles, outline }], edges: outline };
}

/** A flat point set becomes one polygonal face. A collinear set has none. */
export function flatHull(points: readonly Vector[]): HullModel {
  const frame = flatFrame(points);
  if (!frame) return emptyHull;
  const projected: FlatPoint[] = points.map((point, i) => {
    const delta = subtract(point, frame.origin);
    return { i, u: dot(delta, frame.u), v: dot(delta, frame.v) };
  });
  projected.sort((a, b) => a.u - b.u || a.v - b.v || a.i - b.i);
  const ring = [...chain(projected, false), ...chain(projected, true)].map((point) => point.i);
  return ring.length < 3 ? emptyHull : ringFaces(points, ring);
}
