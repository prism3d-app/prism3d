import type { Curve, Flat } from "../../engine/engine";
import { difference, dot, length } from "../../engine/flat";

const FULL_TURN = 2 * Math.PI;

function toLine(from: Flat, to: Flat, point: Flat) {
  const along = difference(to, from);
  const span = dot(along, along);
  const part = span > 0 ? Math.min(1, Math.max(0, dot(difference(point, from), along) / span)) : 0;
  return length(difference(point, [from[0] + along[0] * part, from[1] + along[1] * part]));
}

/** How far a place on the sheet is from a curve drawn there. */
export function distanceTo(curve: Curve, point: Flat): number {
  if (curve.kind === "line") return toLine(curve.from, curve.to, point);
  if (curve.kind === "bezier") return Math.min(...[curve.from, curve.to].map((end) => length(difference(point, end))));
  const out = difference(point, curve.centre);
  const ring = Math.abs(length(out) - curve.radius);
  if (curve.kind === "circle") return ring;
  const turned = (Math.atan2(out[1], out[0]) - curve.start) * Math.sign(curve.sweep);
  const within = ((turned % FULL_TURN) + FULL_TURN) % FULL_TURN <= Math.abs(curve.sweep);
  return within ? ring : Math.min(length(difference(point, curve.from)), length(difference(point, curve.to)));
}

type Area = readonly [x: number, y: number, width: number, height: number];

/** A square part of the sheet that shows this area and all of these curves. Sheet Y runs down. */
export function areaWith([x, y, width, height]: Area, curves: readonly Curve[]): Area {
  const reach = curves.flatMap((curve): Flat[] => {
    if (curve.kind === "line" || curve.kind === "bezier") return [curve.from, curve.to];
    const { centre, radius } = curve;
    return [
      [centre[0] - radius, centre[1] - radius],
      [centre[0] + radius, centre[1] + radius],
    ];
  });
  if (!reach.length) return [x, y, width, height];
  const left = Math.min(x, ...reach.map(([u]) => u));
  const right = Math.max(x + width, ...reach.map(([u]) => u));
  const top = Math.min(y, ...reach.map(([, v]) => -v));
  const bottom = Math.max(y + height, ...reach.map(([, v]) => -v));
  // What already fits is left where it is, so the sheet does not move when the mode opens.
  if (left === x && right === x + width && top === y && bottom === y + height) return [x, y, width, height];
  const span = Math.max(right - left, bottom - top) * 1.1;
  return [(left + right - span) / 2, (top + bottom - span) / 2, span, span];
}
