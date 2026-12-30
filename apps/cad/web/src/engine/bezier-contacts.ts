import { pointOnArc } from "./arc";
import { type ControlPoints, controlPoints, splitBezier } from "./bezier";
import type { ArcCurve, BezierCurve, Flat } from "./engine";
import { cross, difference, dot, length, unit } from "./flat";
import { SAME } from "./outline";
import type { LineCurve, ProfileIssue } from "./profile";

type Trimmed = LineCurve | ArcCurve | BezierCurve;
type Box = readonly [left: number, bottom: number, right: number, top: number];

/** Part of a curve that can be halved, with a box it cannot leave. */
interface Piece {
  readonly box: Box;
  readonly split: () => readonly [Piece, Piece];
}

/** Around a join, the two neighbours are expected to be this close. */
interface Zone {
  readonly centre: Flat;
  readonly radius: number;
}

interface Budget {
  left: number;
}

const LEAF = SAME / 2;
// Curves that run along one another never separate. Stop, and refuse them.
const MAX_VISITS = 100_000;
// Neighbours leaving a join less than about 0.06° apart are a spike, not a corner.
const SPIKE = 1e-3;
const STRAIGHT = Math.PI - 1e-9;

function boxOf(points: readonly Flat[], grow = 0): Box {
  const across = points.map(([x]) => x);
  const up = points.map(([, y]) => y);
  return [Math.min(...across) - grow, Math.min(...up) - grow, Math.max(...across) + grow, Math.max(...up) + grow];
}

const size = ([left, bottom, right, top]: Box) => Math.max(right - left, top - bottom);

const apart = (a: Box, b: Box) => a[0] > b[2] + SAME || b[0] > a[2] + SAME || a[1] > b[3] + SAME || b[1] > a[3] + SAME;

function inZone([left, bottom, right, top]: Box, { centre: [x, y], radius }: Zone) {
  return Math.hypot(Math.max(x - left, right - x), Math.max(y - bottom, top - y)) <= radius;
}

function bezierPiece(points: ControlPoints): Piece {
  return {
    box: boxOf(points),
    split() {
      const [first, second] = splitBezier(points);
      return [bezierPiece(first), bezierPiece(second)];
    },
  };
}

function linePiece(from: Flat, to: Flat): Piece {
  return {
    box: boxOf([from, to]),
    split() {
      const middle: Flat = [from[0] / 2 + to[0] / 2, from[1] / 2 + to[1] / 2];
      return [linePiece(from, middle), linePiece(middle, to)];
    },
  };
}

function arcPiece(arc: ArcCurve, first: number, last: number): Piece {
  // No point of the part is further from the box of its ends than its sagitta.
  const sagitta = arc.radius * (1 - Math.cos((Math.abs(arc.sweep) * (last - first)) / 2));
  return {
    box: boxOf([pointOnArc(arc, first), pointOnArc(arc, last)], sagitta),
    split() {
      const middle = (first + last) / 2;
      return [arcPiece(arc, first, middle), arcPiece(arc, middle, last)];
    },
  };
}

function pieceOf(curve: Trimmed): Piece {
  if (curve.kind === "bezier") return bezierPiece(controlPoints(curve));
  return curve.kind === "arc" ? arcPiece(curve, 0, 1) : linePiece(curve.from, curve.to);
}

/** Whether the parts come within tolerance of one another anywhere outside the zones. */
function meets(a: Piece, b: Piece, zones: readonly Zone[], budget: Budget): boolean {
  if (budget.left-- <= 0) return true;
  if (apart(a.box, b.box) || zones.some((zone) => inZone(a.box, zone) && inZone(b.box, zone))) return false;
  const [wide, other] = size(a.box) >= size(b.box) ? [a, b] : [b, a];
  if (size(wide.box) <= LEAF) return true;
  return wide.split().some((half) => meets(half, other, zones, budget));
}

/** The direction of the first control point that is not at the start. */
function firstLeg([start, ...rest]: readonly Flat[]): Flat | undefined {
  for (const point of rest) {
    const leg = difference(point, start ?? point);
    const span = length(leg);
    if (span > SAME) return unit(leg, span);
  }
  return undefined;
}

function arcLeaving({ centre, from, to, sweep, radius }: ArcCurve, fromStart: boolean): Flat {
  const [x, y] = difference(fromStart ? from : to, centre);
  const turn = ((fromStart ? 1 : -1) * Math.sign(sweep)) / radius;
  return [-y * turn, x * turn];
}

/** The way a curve leaves one of its ends. */
function leaving(curve: Trimmed, join: Flat): Flat | undefined {
  const fromStart = length(difference(join, curve.from)) <= length(difference(join, curve.to));
  if (curve.kind === "arc") return arcLeaving(curve, fromStart);
  const points = curve.kind === "bezier" ? controlPoints(curve) : [curve.from, curve.to];
  return firstLeg(fromStart ? points : points.toReversed());
}

function zoneAt(centre: Flat, a: Flat | undefined, b: Flat | undefined): Zone | undefined {
  if (!a || !b) return undefined;
  const cosine = dot(a, b);
  if (cosine > 0 && Math.abs(cross(a, b)) <= SPIKE) return undefined;
  // The narrower the corner, the further from it the neighbours stay within tolerance.
  return { centre, radius: (4 * SAME) / Math.sqrt(Math.max(0, 1 - cosine) / 2) };
}

/** Neighbours can meet at their common endpoints, nowhere else. At least one is a Bézier curve. */
export function bezierContact(a: Trimmed, b: Trimmed, joins: readonly Flat[]): ProfileIssue | undefined {
  const zones = joins.flatMap((join) => zoneAt(join, leaving(a, join), leaving(b, join)) ?? []);
  if (zones.length < joins.length) return "degenerate";
  return meets(pieceOf(a), pieceOf(b), zones, { left: MAX_VISITS }) ? "crossing" : undefined;
}

function turning([a, b, c, d]: ControlPoints) {
  const legs = [difference(b, a), difference(c, b), difference(d, c)].filter((leg) => length(leg) > 0);
  return legs.slice(1).reduce((sum, leg, at) => {
    const before = legs[at] ?? leg;
    return sum + Math.abs(Math.atan2(cross(before, leg), dot(before, leg)));
  }, 0);
}

function meetsItself(points: ControlPoints, budget: Budget): boolean {
  // A curve whose control polygon turns less than half a turn keeps moving one way.
  if (turning(points) < STRAIGHT) return false;
  if (budget.left-- <= 0 || size(boxOf(points)) <= LEAF) return true;
  const [first, second] = splitBezier(points);
  const zone = zoneAt(first[3], firstLeg(first.toReversed()), firstLeg(second));
  return (
    !zone ||
    meetsItself(first, budget) ||
    meetsItself(second, budget) ||
    meets(bezierPiece(first), bezierPiece(second), [zone], budget)
  );
}

/** A loop, a cusp, or a curve that doubles back over itself. */
export const bezierMeetsItself = (curve: BezierCurve) => meetsItself(controlPoints(curve), { left: MAX_VISITS });
