import { twiceSegmentArea, usableArc } from "./arc";
import { bezierReach, twiceBezierArea, usableBezier } from "./bezier";
import { bezierMeetsItself } from "./bezier-contacts";
import type { Curve, Flat, Profile } from "./engine";
import { cross, difference, finite, length } from "./flat";
import { SAME } from "./outline";
import { contactBetween } from "./profile-contacts";

export type LineCurve = Extract<Curve, { kind: "line" }>;
export type ProfileIssue = "open" | "crossing" | "degenerate";
type TrimmedCurve = Exclude<Curve, { kind: "circle" }>;

export function usableLine(from: Flat, to: Flat) {
  const span = length(difference(to, from));
  return finite(from) && finite(to) && Number.isFinite(span) && span > SAME;
}

/** The solid eligibility rule for both the editor and the kernel boundary. */
export function profileIssue({ curves, open }: Pick<Profile, "curves" | "open">): ProfileIssue | undefined {
  if (open) return "open";
  const first = curves[0];
  if (!first) return "degenerate";
  if (first.kind === "circle") return circleIssue(first, curves.length);
  if (curves.length < 2 || !curves.every(usableTrim)) return "degenerate";
  if (curves.some(({ from }, index) => length(difference(from, (curves.at(index - 1) ?? first).to)) >= SAME))
    return "open";
  return contactIssue(curves, curves.length - 1) ?? areaIssue(curves, first.from);
}

function usableTrim(curve: Curve): curve is TrimmedCurve {
  if (curve.kind === "circle") return false;
  if (curve.kind === "bezier") return usableBezier(curve);
  return curve.kind === "arc" ? usableArc(curve) : usableLine(curve.from, curve.to);
}

function circleIssue({ centre, radius }: Extract<Curve, { kind: "circle" }>, count: number): ProfileIssue | undefined {
  return count === 1 && finite(centre) && Number.isFinite(radius) && radius > 0 ? undefined : "degenerate";
}

/** Whether a chain touches or crosses itself anywhere but at the joints between neighbours. An open one has no joint from its last curve to its first. */
export const chainContact = (curves: readonly TrimmedCurve[], open: boolean) =>
  contactIssue(curves, open ? -1 : curves.length - 1);

/** `last` is the curve that joins back to the first one. */
function contactIssue(curves: readonly TrimmedCurve[], last: number): ProfileIssue | undefined {
  if (curves.some((curve) => curve.kind === "bezier" && bezierMeetsItself(curve))) return "crossing";
  for (const [index, first] of curves.entries()) {
    for (let other = index + 1; other < curves.length; other++) {
      const second = curves[other];
      if (!second) continue;
      const joins = joinedEnds(first, other === index + 1, index === 0 && other === last);
      const issue = contactBetween(first, second, joins);
      if (issue) return issue;
    }
  }
  return undefined;
}

function joinedEnds(first: TrimmedCurve, next: boolean, wraps: boolean): Flat[] {
  if (next) return wraps ? [first.to, first.from] : [first.to];
  return wraps ? [first.from] : [];
}

/** What one curve adds to twice the enclosed area and to the perimeter. */
function sweptBy(curve: TrimmedCurve, origin: Flat): readonly [twiceArea: number, reach: number] {
  if (curve.kind === "bezier") return [twiceBezierArea(curve, origin), bezierReach(curve)];
  const chord = cross(difference(curve.from, origin), difference(curve.to, origin));
  return curve.kind === "arc"
    ? [chord + twiceSegmentArea(curve), curve.radius * Math.abs(curve.sweep)]
    : [chord, length(difference(curve.to, curve.from))];
}

function areaIssue(curves: readonly TrimmedCurve[], origin: Flat): ProfileIssue | undefined {
  // Work relative to the first vertex so translating the same sketch does not change its area.
  let twiceArea = 0;
  let perimeter = 0;
  for (const curve of curves) {
    const [area, reach] = sweptBy(curve, origin);
    twiceArea += area;
    perimeter += reach;
  }
  return Number.isFinite(twiceArea) && Math.abs(twiceArea) > SAME * perimeter ? undefined : "degenerate";
}
