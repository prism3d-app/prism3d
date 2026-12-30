import type { Curve, Flat } from "../engine/engine";
import { cross, difference, dot, length } from "../engine/flat";
import { SAME } from "../engine/outline";

const FULL_TURN = 2 * Math.PI;

/** A whole straight line or a whole circle: what a line or an arc lies on, carried on past its ends. */
export type Support =
  | { readonly kind: "line"; readonly point: Flat; readonly along: Flat }
  | { readonly kind: "circle"; readonly centre: Flat; readonly radius: number };

type Line = Extract<Support, { kind: "line" }>;
type Circle = Extract<Support, { kind: "circle" }>;

/** An angle as a turn of zero up to a whole one. */
export const turn = (angle: number) => ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;
export const angleAt = (centre: Flat, [x, y]: Flat) => Math.atan2(y - centre[1], x - centre[0]);

const at = ({ point, along }: Line, far: number): Flat => [point[0] + along[0] * far, point[1] + along[1] * far];

function lineLine(a: Line, b: Line): Flat[] {
  const lean = cross(a.along, b.along);
  // Lines that run the same way meet nowhere, or all along: neither is a place to stop.
  if (Math.abs(lean) <= SAME * length(a.along) * length(b.along)) return [];
  return [at(a, cross(difference(b.point, a.point), b.along) / lean)];
}

function lineCircle(line: Line, { centre, radius }: Circle): Flat[] {
  const span = length(line.along);
  const from = difference(line.point, centre);
  const middle = -dot(from, line.along) / (span * span);
  const off = Math.abs(cross(from, line.along)) / span;
  if (off > radius + SAME) return [];
  // A line that only touches the circle meets it once.
  const half = Math.sqrt(Math.max(0, radius * radius - off * off)) / span;
  return half * span <= SAME ? [at(line, middle)] : [at(line, middle - half), at(line, middle + half)];
}

function circleCircle(a: Circle, b: Circle): Flat[] {
  const between = difference(b.centre, a.centre);
  const apart = length(between);
  if (apart <= SAME || apart > a.radius + b.radius + SAME || apart < Math.abs(a.radius - b.radius) - SAME) return [];
  const along = (apart * apart + a.radius * a.radius - b.radius * b.radius) / (2 * apart);
  const line: Line = {
    kind: "line",
    point: [a.centre[0] + (between[0] * along) / apart, a.centre[1] + (between[1] * along) / apart],
    along: [-between[1] / apart, between[0] / apart],
  };
  const half = Math.sqrt(Math.max(0, a.radius * a.radius - along * along));
  return half <= SAME ? [line.point] : [at(line, -half), at(line, half)];
}

/** Every place where two whole lines or circles meet. */
export function meetings(a: Support, b: Support): Flat[] {
  if (a.kind === "line") return b.kind === "line" ? lineLine(a, b) : lineCircle(a, b);
  return b.kind === "line" ? lineCircle(b, a) : circleCircle(a, b);
}

/** What a curve lies on, or nothing for a curve that is neither straight nor part of a circle. */
export function supportOf(curve: Curve): Support | undefined {
  if (curve.kind === "line") return { kind: "line", point: curve.from, along: difference(curve.to, curve.from) };
  return curve.kind === "bezier" ? undefined : { kind: "circle", centre: curve.centre, radius: curve.radius };
}

/** Whether a place on a curve's support is on the curve itself, ends included. */
function within(curve: Curve, point: Flat) {
  if (curve.kind === "line") {
    const along = difference(curve.to, curve.from);
    const far = dot(difference(point, curve.from), along) / length(along);
    return far >= -SAME && far <= length(along) + SAME;
  }
  if (curve.kind !== "arc") return true;
  const slack = SAME / curve.radius;
  const travelled = turn((angleAt(curve.centre, point) - curve.start) * Math.sign(curve.sweep) + slack);
  return travelled <= Math.abs(curve.sweep) + 2 * slack;
}

/** Every place where a line or circle, carried on past its ends, meets a curve that is drawn. */
export function crossings(support: Support, boundary: Curve): readonly Flat[] {
  const other = supportOf(boundary);
  if (!other) return [];
  return meetings(support, other).filter((point) => point.every(Number.isFinite) && within(boundary, point));
}
