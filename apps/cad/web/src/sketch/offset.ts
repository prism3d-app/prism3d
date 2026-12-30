import { twiceSegmentArea, usableArc } from "../engine/arc";
import type { ArcCurve, Curve, Flat } from "../engine/engine";
import { cross, difference, dot, finite, length, offset as moved } from "../engine/flat";
import { SAME } from "../engine/outline";
import { chainContact, type LineCurve } from "../engine/profile";
import { angleAt, meetings, type Support, turn } from "./crossings";

const FULL_TURN = 2 * Math.PI;

/**
 * Why an outline has no offset at a distance: it holds a Bézier curve, which has no exact offset; a segment would
 * shrink to nothing; two neighbours would no longer meet; or the result would touch or cross itself.
 */
export type OffsetIssue = "curve" | "collapse" | "gap" | "crossing";
export type OffsetPart = LineCurve | ArcCurve;
export type Offset =
  { readonly ok: true; readonly curves: readonly OffsetPart[] } | { readonly ok: false; readonly issue: OffsetIssue };

const failed = (issue: OffsetIssue): Offset => ({ ok: false, issue });
const isPart = (curve: Curve): curve is OffsetPart => curve.kind === "line" || curve.kind === "arc";
const way = (arc: ArcCurve) => Math.sign(arc.sweep);

/** The direction to the left of travel, one unit long, where a segment is at one of its ends. */
function leftAt(part: OffsetPart, end: Flat): Flat {
  if (part.kind === "line") {
    const [dx, dy] = difference(part.to, part.from);
    const span = Math.hypot(dx, dy);
    return [-dy / span, dx / span];
  }
  // Going anticlockwise, the centre is on the left.
  const [x, y] = difference(end, part.centre);
  const scale = -way(part) / Math.hypot(x, y);
  return [x * scale, y * scale];
}

const shiftedEnd = (part: OffsetPart, end: Flat, distance: number) => moved(end, leftAt(part, end), distance);

/** The whole line or circle the segment lies on once it has moved. A circle keeps its centre. */
function shiftedSupport(part: OffsetPart, distance: number): Support {
  if (part.kind === "arc") return { kind: "circle", centre: part.centre, radius: part.radius - way(part) * distance };
  return { kind: "line", point: shiftedEnd(part, part.from, distance), along: difference(part.to, part.from) };
}

interface Moved {
  readonly part: OffsetPart;
  readonly support: Support;
}

/** Where two neighbours meet once both have moved: where they still touch, or the nearest place their supports cross. */
function joint(a: Moved, b: Moved, distance: number): Flat | undefined {
  const end = shiftedEnd(a.part, a.part.to, distance);
  if (length(difference(end, shiftedEnd(b.part, b.part.from, distance))) <= SAME) return end;
  const away = (point: Flat) => length(difference(point, a.part.to));
  const [nearest] = meetings(a.support, b.support)
    .filter(finite)
    .sort((p, q) => away(p) - away(q));
  return nearest;
}

/** An angle as the nearest way round to it: half a turn either way at most. */
const near = (angle: number) => turn(angle + Math.PI) - Math.PI;
const onCircle = ([x, y]: Flat, radius: number, angle: number): Flat => [
  x + radius * Math.cos(angle),
  y + radius * Math.sin(angle),
];

function arcBetween(part: ArcCurve, radius: number, from: Flat, to: Flat): ArcCurve | undefined {
  const sign = way(part);
  const early = near(angleAt(part.centre, from) - part.start) * sign;
  const late = near(angleAt(part.centre, to) - part.start - part.sweep) * sign;
  const span = Math.abs(part.sweep) + late - early;
  if (!(span > SAME / radius && span < FULL_TURN)) return undefined;
  const start = part.start + sign * early;
  const sweep = sign * span;
  // The ends are put back on the circle, so that they are exactly as far round it as the sweep says.
  const ends = { from: onCircle(part.centre, radius, start), to: onCircle(part.centre, radius, start + sweep) };
  const arc: ArcCurve = { ...part, ...ends, radius, start, sweep };
  return usableArc(arc) ? arc : undefined;
}

/** The moved segment between its two new ends, or nothing when it would run backwards or be left with no length. */
function between({ part, support }: Moved, from: Flat, to: Flat): OffsetPart | undefined {
  if (part.kind === "arc") return support.kind === "circle" ? arcBetween(part, support.radius, from, to) : undefined;
  const along = difference(part.to, part.from);
  return dot(difference(to, from), along) > SAME * length(along) ? { ...part, from, to } : undefined;
}

/** The new end of every segment, in order. An open chain's last end only moves sideways. */
function endsOf(all: readonly Moved[], open: boolean, distance: number): (Flat | undefined)[] {
  return all.map((current, at) => {
    const next = all[at + 1] ?? (open ? undefined : all[0]);
    return next ? joint(current, next, distance) : shiftedEnd(current.part, current.part.to, distance);
  });
}

function rebuilt(all: readonly Moved[], ends: readonly Flat[], open: boolean, distance: number) {
  const made: OffsetPart[] = [];
  for (const [at, current] of all.entries()) {
    const first = open ? shiftedEnd(current.part, current.part.from, distance) : ends.at(-1);
    const from = at === 0 ? first : ends[at - 1];
    const to = ends[at];
    const part = from && to && between(current, from, to);
    if (!part) return undefined;
    made.push(part);
  }
  return made;
}

/**
 * A chain of lines and arcs moved sideways by a distance: to the left of the way it is drawn, or to the right for a
 * distance below zero. Lines stay parallel, arcs keep their centres, and corners stay sharp. Every segment keeps its
 * item name.
 */
export function offsetChain(curves: readonly Curve[], open: boolean, distance: number): Offset {
  if (!curves.length || !curves.every(isPart)) return failed("curve");
  const all = curves.map((part): Moved => ({ part, support: shiftedSupport(part, distance) }));
  if (all.some(({ support }) => support.kind === "circle" && !(support.radius > SAME))) return failed("collapse");
  const ends = endsOf(all, open, distance);
  if (!ends.every((end) => end !== undefined)) return failed("gap");
  const made = rebuilt(all, ends, open, distance);
  if (!made) return failed("collapse");
  return chainContact(made, open) ? failed("crossing") : { ok: true, curves: made };
}

/** Whether the inside of a closed chain is on the left of the way it is drawn. */
export function insideIsLeft(curves: readonly Curve[]) {
  const origin = curves[0]?.kind === "circle" ? undefined : curves[0]?.from;
  if (!origin) return true;
  let twiceArea = 0;
  for (const curve of curves) {
    if (!isPart(curve)) continue;
    twiceArea += cross(difference(curve.from, origin), difference(curve.to, origin));
    if (curve.kind === "arc") twiceArea += twiceSegmentArea(curve);
  }
  return twiceArea >= 0;
}
