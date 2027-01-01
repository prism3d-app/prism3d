import type { Bounds, Transform, Vector, ViewBody } from "@prism3d/shared/viewport";
import { center, dot, IDENTITY, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { alignUp } from "./lay-flat";
import { FACET, turnSurface } from "./turn-surface";

type Surface = NonNullable<ReturnType<typeof turnSurface>>;
export type TurnEstimate = {
  readonly correction: Transform;
  readonly before: number;
  readonly after: number;
};

const UP: Vector = [0, 0, 1];
const AXES: readonly Vector[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, -1],
];
const MAX_FACE_DIRECTIONS = 8;
const OVERHANG = Math.SQRT1_2; // 45° from a vertical wall.
// Count a face slightly shallower than that cutoff. A placed matrix can round it the other way.
const OVERHANG_MARGIN = 0.02;
const CONTACT_MM = 0.0001;
const MIN_IMPROVEMENT = 0.05;
const SCORE_EPSILON = 0.000001;

function scalar(data: Float64Array, i: number, [x, y, z]: Vector) {
  return x * (data[i] ?? NaN) + y * (data[i + 1] ?? NaN) + z * (data[i + 2] ?? NaN);
}

function range({ facets, end }: Surface, axis: Vector): readonly [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (let at = 0; at < end; at += FACET) {
    const a = scalar(facets, at, axis);
    const b = scalar(facets, at + 3, axis);
    const c = scalar(facets, at + 6, axis);
    low = Math.min(low, a, b, c);
    high = Math.max(high, a, b, c);
  }
  return [low, high];
}

function estimate(surface: Surface, axis: Vector) {
  const floor = range(surface, axis)[0] + CONTACT_MM;
  const { facets, end } = surface;
  let exposure = 0;
  for (let at = 0; at < end; at += FACET) {
    const down = -scalar(facets, at + 9, axis);
    if (down <= OVERHANG - OVERHANG_MARGIN) continue;
    const high = Math.max(scalar(facets, at, axis), scalar(facets, at + 3, axis), scalar(facets, at + 6, axis));
    if (high > floor) exposure += down * (facets[at + 12] ?? NaN);
  }
  return exposure;
}

/** Area sitting on the bed and facing it. A broad base should beat a low-overhang tip. */
export function bedContact(surface: Surface, axis: Vector) {
  const floor = range(surface, axis)[0] + 0.05;
  const { facets, end } = surface;
  let area = 0;
  for (let at = 0; at < end; at += FACET) {
    if (-scalar(facets, at + 9, axis) < 0.985) continue;
    const high = Math.max(scalar(facets, at, axis), scalar(facets, at + 3, axis), scalar(facets, at + 6, axis));
    if (high <= floor) area += facets[at + 12] ?? 0;
  }
  return area;
}

type Direction = { readonly axis: Vector; readonly largest: number; readonly area: number };

function faceDirections({ facets, end }: Surface) {
  const bins = new Map<number, Direction>();
  for (let at = 9; at < end; at += FACET) {
    const axis: Vector = [-(facets[at] ?? NaN), -(facets[at + 1] ?? NaN), -(facets[at + 2] ?? NaN)];
    const area = facets[at + 3] ?? NaN;
    const [x, y, z] = axis.map((value) => Math.round(value * 4));
    const key = (x ?? 0) * 81 + (y ?? 0) * 9 + (z ?? 0);
    const previous = bins.get(key);
    const keep = previous && previous.largest >= area;
    bins.set(key, {
      axis: keep ? previous.axis : axis,
      largest: keep ? previous.largest : area,
      area: area + (previous?.area ?? 0),
    });
  }
  return [...bins.values()].sort((a, b) => b.area - a.area).map(({ axis }) => axis);
}

function directions(surface: Surface) {
  const axes: Vector[] = [...AXES];
  for (const axis of faceDirections(surface)) {
    if ([UP, ...axes].some((existing) => dot(existing, axis) > 1 - 1e-8)) continue;
    axes.push(axis);
    if (axes.length === AXES.length + MAX_FACE_DIRECTIONS) break;
  }
  // Keep the gentlest turn when exposures tie. Stable sort retains fixed/mesh order as the last tie break.
  return axes.sort((a, b) => b[2] - a[2]);
}

function seat(surface: Surface, bounds: Bounds, direction: Vector): Transform {
  const [x, y, z] = alignUp(direction);
  const [oldX, oldY] = center(bounds);
  const [lx, hx] = range(surface, [x[0], y[0], z[0]]);
  const [ly, hy] = range(surface, [x[1], y[1], z[1]]);
  const [bottom] = range(surface, direction);
  return [x, y, z, subtract([oldX, oldY, 0], [(lx + hx) / 2, (ly + hy) / 2, bottom])];
}

/** Compare actual placed facets. `undefined` is unverified; `null` means leave it alone. */
export function estimateTurn(bodies: readonly ViewBody[], bounds: Bounds): TurnEstimate | null | undefined {
  const surface = turnSurface(bodies);
  if (!surface) return;
  const before = estimate(surface, IDENTITY[2]);
  if (before <= SCORE_EPSILON) return null;
  let choice: Vector | undefined;
  let after = before;
  for (const axis of directions(surface)) {
    const next = estimate(surface, axis);
    if (next >= after - SCORE_EPSILON) continue;
    after = next;
    choice = axis;
  }
  if (!choice || before - after < Math.max(before * MIN_IMPROVEMENT, SCORE_EPSILON)) return null;
  return { before, after, correction: seat(surface, bounds, choice) };
}

export { estimate as supportExposure, MIN_IMPROVEMENT, SCORE_EPSILON };
