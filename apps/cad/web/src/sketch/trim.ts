import type { ArcCurve, Curve, Flat } from "../engine/engine";
import { difference, dot, length } from "../engine/flat";
import { SAME } from "../engine/outline";
import type { LineCurve } from "../engine/profile";
import { angleAt, crossings, type Support, supportOf, turn } from "./crossings";

export type ChainEnd = "start" | "end";

/** Something an end can stop at: another part of the chain, a construction line or a projected edge. */
export interface Boundary {
  readonly label: string;
  readonly curve: Curve;
}

/**
 * One place where an end of an open chain can stop. Trimming cuts the end back to a boundary it crosses; extending
 * carries it on, straight or round its own circle, to a boundary ahead of it.
 */
export interface Stop {
  readonly end: ChainEnd;
  readonly action: "trim" | "extend";
  readonly boundary: string;
  /** The segment that changes. Every other segment stays as it is. */
  readonly item: string;
  readonly at: Flat;
  /** How long the segment becomes: millimetres along a line, or radians round an arc. */
  readonly travel: number;
  /** The part that is taken away or added. */
  readonly piece: LineCurve | ArcCurve;
  /** The segment as it is now. */
  readonly curve: LineCurve | ArcCurve;
}

type Trimmed = LineCurve | ArcCurve;

/** How far along the segment a place on its support is, counted from the end that stays where it is. */
function travelTo(curve: Trimmed, end: ChainEnd, point: Flat) {
  if (curve.kind === "line") {
    const along = difference(curve.to, curve.from);
    const fixed = end === "end" ? curve.from : curve.to;
    return (dot(difference(point, fixed), along) / length(along)) * (end === "end" ? 1 : -1);
  }
  const way = Math.sign(curve.sweep) * (end === "end" ? 1 : -1);
  const fixed = end === "end" ? curve.start : curve.start + curve.sweep;
  return turn((angleAt(curve.centre, point) - fixed) * way);
}

const reachOf = (curve: Trimmed) =>
  curve.kind === "line" ? length(difference(curve.to, curve.from)) : Math.abs(curve.sweep);
/** Places closer than this along the segment are the same place. */
const slackOf = (curve: Trimmed) => (curve.kind === "line" ? SAME : SAME / curve.radius);

/** The part of the segment's support between its free end and the stop. */
function pieceOf(curve: Trimmed, end: ChainEnd, at: Flat, travel: number): Trimmed {
  const free = end === "end" ? curve.to : curve.from;
  if (curve.kind === "line") return { kind: "line", item: curve.item, from: free, to: at };
  const way = Math.sign(curve.sweep) * (end === "end" ? 1 : -1);
  const start = end === "end" ? curve.start + curve.sweep : curve.start;
  return { ...curve, from: free, to: at, start, sweep: way * (travel - Math.abs(curve.sweep)) };
}

function stopsAt(curve: Trimmed, end: ChainEnd, support: Support, { label, curve: boundary }: Boundary): Stop[] {
  const [reach, slack] = [reachOf(curve), slackOf(curve)];
  return crossings(support, boundary).flatMap((at): Stop[] => {
    const travel = travelTo(curve, end, at);
    // A stop at either end of the segment as it is would change nothing, or leave nothing.
    if (travel <= slack || Math.abs(travel - reach) <= slack) return [];
    // Round an arc, a place just behind the end that stays is a whole turn ahead of it.
    if (curve.kind === "arc" && travel >= 2 * Math.PI - slack) return [];
    const action = travel < reach ? "trim" : "extend";
    return [
      { end, action, boundary: label, item: curve.item, at, travel, piece: pieceOf(curve, end, at, travel), curve },
    ];
  });
}

const trimmed = (curve: Curve | undefined): curve is Trimmed => curve?.kind === "line" || curve?.kind === "arc";

/** Stops that are the same place for the same end are one stop, named after the first boundary there. */
function distinct(stops: readonly Stop[]) {
  return stops.filter(
    (stop, at) =>
      stops.findIndex((other) => other.end === stop.end && length(difference(other.at, stop.at)) <= SAME) === at,
  );
}

/**
 * Every place the two ends of an open chain can stop, nearest first for each end. A Bézier curve has no exact
 * shorter or longer form here, so its end has no stops, and it is not a boundary.
 */
export function chainStops(curves: readonly Curve[], others: readonly Boundary[]): readonly Stop[] {
  const ends: readonly (readonly [ChainEnd, number])[] = [
    ["end", curves.length - 1],
    ["start", 0],
  ];
  return ends.flatMap(([end, place]) => {
    const curve = curves[place];
    const support = trimmed(curve) ? supportOf(curve) : undefined;
    if (!trimmed(curve) || !support) return [];
    const own = curves.flatMap((curve, at) => (at === place ? [] : [{ label: `segment ${at + 1}`, curve }]));
    const stops = [...own, ...others].flatMap((boundary) => stopsAt(curve, end, support, boundary));
    return distinct(stops.sort((a, b) => a.travel - b.travel));
  });
}
