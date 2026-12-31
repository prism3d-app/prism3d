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

function closerIndex(distance: number, best: number, i: number, j: number, a: number, b: number) {
  if (distance > best) return true;
  if (distance !== best) return false;
  if (i !== a) return i < a;
  return j < b;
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
      const distance = dot(subtract(pi, pj), subtract(pi, pj));
      if (!closerIndex(distance, best, i, j, a, b)) continue;
      best = distance;
      a = i;
      b = j;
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

function unitNormal(pa: Vector, pb: Vector, pc: Vector): Vector | undefined {
  const normal = cross(subtract(pb, pa), subtract(pc, pa));
  const span = Math.hypot(...normal);
  if (span <= OUTSIDE_MM) return;
  return [normal[0] / span, normal[1] / span, normal[2] / span];
}

function baseOf(points: readonly Vector[], a: number, b: number, c: number) {
  const pa = points[a];
  const pb = points[b];
  const pc = c < 0 ? undefined : points[c];
  const unit = pa && pb && pc ? unitNormal(pa, pb, pc) : undefined;
  return pa && unit ? { pa, unit } : undefined;
}

/** Four non-coplanar points, or nothing when the set is flat. Index order is deterministic. */
export function simplex(points: readonly Vector[]): readonly [number, number, number, number] | undefined {
  const { a, b, apart } = farthestPair(points);
  if (!apart) return;
  const c = farthestFrom(points, (index) => lineDistance(points, a, b, index));
  const base = baseOf(points, a, b, c);
  if (!base) return;
  const d = farthestFrom(points, (index) => {
    const point = points[index];
    return point ? Math.abs(dot(base.unit, subtract(point, base.pa))) : 0;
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

function placed(points: readonly Vector[], index: number | undefined) {
  return index === undefined ? undefined : points[index];
}

function fan(points: readonly Vector[], start: Vector, ring: readonly number[], at: number): Triangle | undefined {
  const b = placed(points, ring[at]);
  const c = placed(points, ring[at + 1]);
  return b && c ? [start, b, c] : undefined;
}

function ringEdge(points: readonly Vector[], ring: readonly number[], at: number): Segment | undefined {
  const a = placed(points, ring[at]);
  const b = placed(points, ring[(at + 1) % ring.length]);
  return a && b ? [a, b] : undefined;
}

function ringFaces(points: readonly Vector[], ring: readonly number[]): HullModel {
  const start = placed(points, ring[0]);
  if (!start) return emptyHull;
  const triangles: Triangle[] = [];
  for (let i = 1; i < ring.length - 1; i++) {
    const triangle = fan(points, start, ring, i);
    if (triangle) triangles.push(triangle);
  }
  const outline: Segment[] = [];
  for (let at = 0; at < ring.length; at++) {
    const edge = ringEdge(points, ring, at);
    if (edge) outline.push(edge);
  }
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
