import type { ArcCurve, Flat } from "./engine";
import { cross, difference, finite, length, unit } from "./flat";
import { SAME } from "./outline";

const QUARTER_TURN = Math.PI / 2;
const FULL_TURN = 2 * Math.PI;
const cardinalDirections: readonly Flat[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

function circularPoint(centre: Flat, radius: number, angle: number): Flat {
  const quarterTurns = angle / QUARTER_TURN;
  const cardinal = Number.isInteger(quarterTurns) ? cardinalDirections.at(quarterTurns % 4) : undefined;
  const [x, y] = cardinal ?? [Math.cos(angle), Math.sin(angle)];
  return [centre[0] + radius * x, centre[1] + radius * y];
}

const radians = (degrees: number) => (degrees / 90) * QUARTER_TURN;
const partial = (sweep: number, turn: number) => Math.abs(sweep) > 0 && Math.abs(sweep) < turn;

/** A point at a sketch angle in degrees, with exact coordinates at cardinal angles. */
export function radialPoint(centre: Flat, radius: number, degrees: number): Flat {
  return circularPoint(centre, radius, radians(degrees % 360));
}

export function arcCurve(
  item: string,
  centre: Flat,
  radius: number,
  startDegrees: number,
  sweepDegrees: number,
): ArcCurve | undefined {
  if (!partial(sweepDegrees, 360)) return undefined;
  const degrees = startDegrees % 360;
  const start = radians(degrees);
  const sweep = radians(sweepDegrees);
  const from = radialPoint(centre, radius, degrees);
  // Combine the input degrees before converting so an endpoint on a cardinal axis stays exact.
  const to = radialPoint(centre, radius, degrees + sweepDegrees);
  const arc: ArcCurve = { kind: "arc", item, from, to, centre, radius, start, sweep };
  return usableArc(arc) ? arc : undefined;
}

export function pointOnArc(arc: ArcCurve, fraction: number): Flat {
  if (fraction === 0) return arc.from;
  if (fraction === 1) return arc.to;
  return circularPoint(arc.centre, arc.radius, arc.start + arc.sweep * fraction);
}

export function usableArc(arc: ArcCurve) {
  const { centre, from, to, start, sweep, radius } = arc;
  if (!(Number.isFinite(radius) && radius > 0 && Number.isFinite(start) && partial(sweep, FULL_TURN))) return false;
  if (![centre, from, to].every(finite) || !onSupport(arc)) return false;
  return usableBend(arc);
}

function usableBend(arc: ArcCurve) {
  const { from, to, sweep } = arc;
  const chord = difference(to, from);
  const span = length(chord);
  if (!(Number.isFinite(span) && span > SAME)) return false;
  // The kernel constructs the arc through three points; all three must still describe a curve
  // after the centre and radius have been applied in floating point.
  const bend = cross(unit(chord, span), difference(pointOnArc(arc, 0.5), from));
  return Number.isFinite(bend) && Math.sign(bend) === -Math.sign(sweep);
}

function onSupport({ centre, radius, from, to, start, sweep }: ArcCurve) {
  // A joined endpoint may have been computed from the neighbour, and the constructor
  // adds angles in degrees for exact cardinals. Allow arithmetic roundoff, not a sketch gap.
  const roundoff = 8 * Number.EPSILON * Math.max(radius, Math.abs(centre[0]), Math.abs(centre[1]));
  return (
    length(difference(from, circularPoint(centre, radius, start))) <= roundoff &&
    length(difference(to, circularPoint(centre, radius, start + sweep))) <= roundoff
  );
}

/** Whether a point already on the supporting circle lies on the trimmed arc. */
export function reachesArc(arc: ArcCurve, point: Flat) {
  if ([arc.from, arc.to].some((end) => length(difference(point, end)) <= SAME)) return true;
  const [x, y] = difference(point, arc.centre);
  const turn = ((Math.atan2(y, x) - arc.start) * Math.sign(arc.sweep)) % FULL_TURN;
  return (turn < 0 ? turn + FULL_TURN : turn) <= Math.abs(arc.sweep);
}

/** Signed area between the arc and its chord, doubled for the polygon area sum. */
export function twiceSegmentArea({ radius, sweep }: ArcCurve) {
  // Avoid subtracting nearly equal values for shallow arcs.
  const square = sweep * sweep;
  const segment = Math.abs(sweep) < 0.01 ? ((sweep * square) / 6) * (1 - square / 20) : sweep - Math.sin(sweep);
  return radius * (radius * segment);
}
