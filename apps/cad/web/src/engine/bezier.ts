import type { BezierCurve, Flat } from "./engine";
import { cross, difference, finite, length } from "./flat";
import { SAME } from "./outline";

export type ControlPoints = readonly [Flat, Flat, Flat, Flat];

export const controlPoints = ({ from, handles: [first, second], to }: BezierCurve): ControlPoints => [
  from,
  first,
  second,
  to,
];

const between = ([ax, ay]: Flat, [bx, by]: Flat, at: number): Flat => [ax + (bx - ax) * at, ay + (by - ay) * at];

/** De Casteljau's construction. Both parts are exact cubic curves of the original. */
export function splitBezier([a, b, c, d]: ControlPoints, at = 0.5): readonly [ControlPoints, ControlPoints] {
  const ab = between(a, b, at);
  const bc = between(b, c, at);
  const cd = between(c, d, at);
  const abc = between(ab, bc, at);
  const bcd = between(bc, cd, at);
  const middle = between(abc, bcd, at);
  return [
    [a, ab, abc, middle],
    [middle, bcd, cd, d],
  ];
}

export function pointOnBezier(curve: BezierCurve, fraction: number): Flat {
  if (fraction === 0) return curve.from;
  if (fraction === 1) return curve.to;
  return splitBezier(controlPoints(curve), fraction)[0][3];
}

/** Evenly spaced parameters, for drawing only. The saved curve and the solid stay exact. */
export function bezierSamples(curve: BezierCurve, segments: number): Flat[] {
  return Array.from({ length: segments + 1 }, (_, at) => pointOnBezier(curve, at / segments));
}

/** No longer than this; the control polygon bounds the curve's length. */
export function bezierReach(curve: BezierCurve) {
  const [a, b, c, d] = controlPoints(curve);
  return length(difference(b, a)) + length(difference(c, b)) + length(difference(d, c));
}

export function usableBezier(curve: BezierCurve) {
  const span = length(difference(curve.to, curve.from));
  return controlPoints(curve).every(finite) && Number.isFinite(span) && span > SAME;
}

export function bezierCurve(item: string, from: Flat, first: Flat, second: Flat, to: Flat): BezierCurve | undefined {
  const curve: BezierCurve = { kind: "bezier", item, from, to, handles: [first, second] };
  return usableBezier(curve) ? curve : undefined;
}

// The integral of each cubic basis function with each basis function of the derivative.
const AREA_WEIGHTS = [
  [1 / 2, 1 / 5, 1 / 20],
  [3 / 10, 3 / 10, 3 / 20],
  [3 / 20, 3 / 10, 3 / 10],
  [1 / 20, 1 / 5, 1 / 2],
] as const;

/** Signed area swept from the origin along the curve, doubled for the polygon area sum. */
export function twiceBezierArea(curve: BezierCurve, origin: Flat) {
  const [a, b, c, d] = controlPoints(curve).map((point) => difference(point, origin)) as unknown as ControlPoints;
  const legs = [difference(b, a), difference(c, b), difference(d, c)];
  return [a, b, c, d].reduce(
    (sum, point, at) =>
      sum + legs.reduce((part, leg, to) => part + (AREA_WEIGHTS[at]?.[to] ?? 0) * cross(point, leg), 0),
    0,
  );
}
