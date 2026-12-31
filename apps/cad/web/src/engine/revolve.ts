import type { OcctKernel, Vec3 } from "occt-wasm";
import { reachesArc } from "./arc";
import { controlPoints } from "./bezier";
import { type Curve, EngineFailure, type Flat, type Point, type Profile, type StraightEdge } from "./engine";
import { sweptProfile } from "./extrusion";
import { planeAxes } from "./face-frame";
import { onPlane, SAME } from "./outline";
import type { KeepShape } from "./parts";

const coords = ({ x, y, z }: Vec3): Point => [x, y, z];
const vec = ([x, y, z]: Point): Vec3 => ({ x, y, z });
const difference = ([x, y, z]: Point, [a, b, c]: Point): Point => [x - a, y - b, z - c];
const dot = ([x, y, z]: Point, [a, b, c]: Point) => x * a + y * b + z * c;

function inSketch(profile: Profile, axis: StraightEdge) {
  const origin = coords(onPlane(profile, [0, 0]));
  const [right, up, normal] = profile.frame
    ? [profile.frame.right, profile.frame.up, profile.frame.normal]
    : planeAxes[profile.plane];
  const from = difference(axis.from, origin);
  const to = difference(axis.to, origin);
  if (![from, to].every((point) => Math.abs(dot(point, normal)) <= SAME)) return undefined;
  const at: Flat = [dot(from, right), dot(from, up)];
  const direction = difference(to, from);
  const dx = dot(direction, right);
  const dy = dot(direction, up);
  const length = Math.hypot(dx, dy);
  if (!(length > SAME) || !Number.isFinite(length)) return undefined;
  const across: Flat = [-dy / length, dx / length];
  const directionMm: Point = [
    (right[0] * dx + up[0] * dy) / length,
    (right[1] * dx + up[1] * dy) / length,
    (right[2] * dx + up[2] * dy) / length,
  ];
  return { at, direction: vec(directionMm), across };
}

type Range = readonly [low: number, high: number];
const range = (given: readonly number[]): Range => [Math.min(...given), Math.max(...given)];

function bezierRange(values: readonly [number, number, number, number]) {
  const [a, b, c, d] = values;
  const span = a - 2 * b + c;
  const bend = b - 2 * c + d - span;
  const slope = b - a;
  const discriminant = span * span - bend * slope;
  const roots =
    bend === 0
      ? span === 0
        ? []
        : [-slope / (2 * span)]
      : discriminant < 0
        ? []
        : [(-span + Math.sqrt(discriminant)) / bend, (-span - Math.sqrt(discriminant)) / bend];
  const along = (u: number) => {
    const v = 1 - u;
    return v ** 3 * a + 3 * v ** 2 * u * b + 3 * v * u ** 2 * c + u ** 3 * d;
  };
  return range([a, d, ...roots.filter((u) => u > 0 && u < 1).map(along)]);
}

function spanOf(curve: Curve, at: Flat, across: Flat): Range {
  const [x, y] = across;
  const signed = ([a, b]: Flat) => (a - at[0]) * x + (b - at[1]) * y;
  if (curve.kind === "circle") {
    const centre = signed(curve.centre);
    return [centre - curve.radius, centre + curve.radius];
  }
  if (curve.kind === "bezier") {
    const [a, b, c, d] = controlPoints(curve);
    return bezierRange([signed(a), signed(b), signed(c), signed(d)]);
  }
  const ends = [signed(curve.from), signed(curve.to)];
  if (curve.kind === "line") return range(ends);
  const [a, b] = curve.centre;
  for (const side of [-curve.radius, curve.radius]) {
    if (reachesArc(curve, [a + side * x, b + side * y])) ends.push(signed(curve.centre) + side);
  }
  return range(ends);
}

function touchesBothSides(profile: Profile, at: Flat, across: Flat) {
  let min = Infinity;
  let max = -Infinity;
  for (const curve of profile.curves) {
    const [low, high] = spanOf(curve, at, across);
    if (!Number.isFinite(low) || !Number.isFinite(high)) return true;
    min = Math.min(min, low);
    max = Math.max(max, high);
  }
  return min < -SAME && max > SAME;
}

export function revolved(
  kernel: OcctKernel,
  keep: KeepShape,
  hashLimit: number,
  step: string,
  profile: Profile,
  axis: StraightEdge,
  degrees: number,
) {
  const local = inSketch(profile, axis);
  if (!local || !(degrees > 0 && degrees <= 360) || touchesBothSides(profile, local.at, local.across)) {
    throw new EngineFailure("impossible");
  }
  const { direction, at } = local;
  const point = onPlane(profile, at);
  // Build a true full turn through OCCT, not two half-turn solids with an artificial seam.
  const angle = (degrees / 180) * Math.PI;
  return sweptProfile(kernel, keep, hashLimit, step, profile, (face, hashes) =>
    kernel.revolveWithHistory(face, { point, direction }, angle, hashes, hashLimit),
  );
}
