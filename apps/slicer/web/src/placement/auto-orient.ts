import type { Bounds, Transform, Vector, ViewBody } from "@prism3d/shared/viewport";
import { center, dot, IDENTITY, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cross } from "../measure/mesh-triangles";
import { composePlacement } from "./affine";
import { MIN_IMPROVEMENT, SCORE_EPSILON, supportExposure } from "./auto-turn";
import { alignUp } from "./lay-flat";
import { FACET, turnSurface } from "./turn-surface";

type Surface = NonNullable<ReturnType<typeof turnSurface>>;
type Choice = { readonly up: Vector; readonly rotation: Transform; readonly score: number; readonly angle: number };

const UP: Vector = [0, 0, 1];
const AXES: readonly Vector[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, -1],
];
const MAX_FACE_DIRECTIONS = 8;
// Fixed steps keep the X/Y search bounded. 15° is enough to land between the axis and face bins.
const STEP = Math.PI / 12;
const STEPS = 24;
const SAME_DIRECTION = 1 - 1e-8;

function scalar(data: Float64Array, i: number, [x, y, z]: Vector) {
  return x * (data[i] ?? NaN) + y * (data[i + 1] ?? NaN) + z * (data[i + 2] ?? NaN);
}

function project({ facets, end }: Surface, axis: Vector): readonly [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (let at = 0; at < end; at += FACET) {
    low = Math.min(low, scalar(facets, at, axis), scalar(facets, at + 3, axis), scalar(facets, at + 6, axis));
    high = Math.max(high, scalar(facets, at, axis), scalar(facets, at + 3, axis), scalar(facets, at + 6, axis));
  }
  return [low, high];
}

function rotate(vector: Vector, axis: Vector, angle: number): Vector {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const turned = cross(axis, vector);
  const along = dot(axis, vector) * (1 - cosine);
  return [
    vector[0] * cosine + turned[0] * sine + axis[0] * along,
    vector[1] * cosine + turned[1] * sine + axis[1] * along,
    vector[2] * cosine + turned[2] * sine + axis[2] * along,
  ];
}

function distinct(directions: readonly Vector[], next: Vector) {
  return directions.every((axis) => dot(axis, next) <= SAME_DIRECTION) && dot(UP, next) <= SAME_DIRECTION;
}

function faceDirections({ facets, end }: Surface) {
  const bins = new Map<number, { axis: Vector; largest: number; area: number }>();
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

function upDirections(surface: Surface) {
  const directions: Vector[] = [...AXES];
  for (const axis of faceDirections(surface)) {
    if (!distinct(directions, axis)) continue;
    directions.push(axis);
    if (directions.length === AXES.length + MAX_FACE_DIRECTIONS) break;
  }
  for (const axis of [
    [1, 0, 0],
    [0, 1, 0],
  ] as const) {
    for (let step = 1; step < STEPS; step++) {
      const tilted = rotate(UP, axis, step * STEP);
      if (distinct(directions, tilted)) directions.push(tilted);
    }
  }
  return directions;
}

function turnAngle([x, y, z]: Transform) {
  const trace = x[0] + y[1] + z[2];
  return Math.acos(Math.min(1, Math.max(-1, (trace - 1) / 2)));
}

/** Smallest plate rotation that sends `up` to +Z. Twist about Z does not change exposure. */
function smallestTwist(up: Vector): Transform {
  const aligned = alignUp(up);
  const [x, y] = aligned;
  const parallel = x[0] + y[1];
  const perpendicular = y[0] - x[1];
  const radius = Math.hypot(parallel, perpendicular);
  if (radius <= 1e-12) return aligned;
  const cosine = parallel / radius;
  const sine = perpendicular / radius;
  const yaw: Transform = [[cosine, sine, 0], [-sine, cosine, 0], UP, IDENTITY[3]];
  return composePlacement(yaw, aligned);
}

function yawOnly(angle: number): Transform {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return [[cosine, sine, 0], [-sine, cosine, 0], UP, IDENTITY[3]];
}

function prefer(score: number, angle: number, best: Choice | undefined) {
  if (!Number.isFinite(score) || !Number.isFinite(angle)) return false;
  if (!best || score < best.score - SCORE_EPSILON) return true;
  return Math.abs(score - best.score) <= SCORE_EPSILON && angle < best.angle - 1e-9;
}

function choose(surface: Surface, before: number) {
  let best: Choice | undefined;
  const accept = (up: Vector, rotation: Transform, score: number) => {
    const angle = turnAngle(rotation);
    if (!prefer(score, angle, best)) return;
    best = { up, rotation, score, angle };
  };
  for (const up of upDirections(surface)) accept(up, smallestTwist(up), supportExposure(surface, up));
  // A pure yaw leaves +Z in place, so exposure cannot improve. It is still a candidate.
  for (let step = 1; step < STEPS; step++) accept(UP, yawOnly(step * STEP), before);
  return best;
}

function seat(surface: Surface, bounds: Bounds, rotation: Transform, up: Vector): Transform {
  const [x, y, z] = rotation;
  const [oldX, oldY] = center(bounds);
  const [lowX, highX] = project(surface, [x[0], y[0], z[0]]);
  const [lowY, highY] = project(surface, [x[1], y[1], z[1]]);
  const [bottom] = project(surface, up);
  return [x, y, z, subtract([oldX, oldY, 0], [(lowX + highX) / 2, (lowY + highY) / 2, bottom])];
}

/** Search X, Y, and Z. `undefined` is unverified; `null` means leave the part alone. */
export function orientPlacement(bodies: readonly ViewBody[], bounds: Bounds): Transform | null | undefined {
  const surface = turnSurface(bodies);
  if (!surface) return;
  const before = supportExposure(surface, UP);
  if (!Number.isFinite(before)) return;
  if (before <= SCORE_EPSILON) return null;
  const choice = choose(surface, before);
  if (!choice || before - choice.score < Math.max(before * MIN_IMPROVEMENT, SCORE_EPSILON)) return null;
  return seat(surface, bounds, choice.rotation, choice.up);
}
