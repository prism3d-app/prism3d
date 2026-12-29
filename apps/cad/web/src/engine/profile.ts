import type { Curve, Flat, Profile } from "./engine";
import { SAME } from "./outline";

export type LineCurve = Extract<Curve, { kind: "line" }>;
export type ProfileIssue = "open" | "crossing" | "degenerate";

const difference = ([ax, ay]: Flat, [bx, by]: Flat): Flat => [ax - bx, ay - by];
const cross = ([ax, ay]: Flat, [bx, by]: Flat) => ax * by - ay * bx;
const dot = ([ax, ay]: Flat, [bx, by]: Flat) => ax * bx + ay * by;
const length = ([x, y]: Flat) => Math.hypot(x, y);
const finite = (point: Flat) => point.every(Number.isFinite);

export function usableLine(from: Flat, to: Flat) {
  const span = length(difference(to, from));
  return finite(from) && finite(to) && Number.isFinite(span) && span > SAME;
}

function direction({ from, to }: LineCurve): Flat {
  const delta = difference(to, from);
  const span = length(delta);
  return [delta[0] / span, delta[1] / span];
}

function side(line: LineCurve, point: Flat) {
  return cross(direction(line), difference(point, line.from));
}

function reaches({ from, to }: LineCurve, [x, y]: Flat) {
  return (
    x >= Math.min(from[0], to[0]) - SAME &&
    x <= Math.max(from[0], to[0]) + SAME &&
    y >= Math.min(from[1], to[1]) - SAME &&
    y <= Math.max(from[1], to[1]) + SAME
  );
}

const oppositeSigns = (a: number, b: number) => (a < 0 && b > 0) || (a > 0 && b < 0);
const onLine = (distance: number) => Math.abs(distance) <= SAME;
const onSegment = (line: LineCurve, point: Flat, distance: number) => onLine(distance) && reaches(line, point);

function touches(a: LineCurve, b: LineCurve) {
  const first = side(a, b.from);
  const last = side(a, b.to);
  const start = side(b, a.from);
  const end = side(b, a.to);
  return (
    (oppositeSigns(first, last) && oppositeSigns(start, end)) ||
    onSegment(a, b.from, first) ||
    onSegment(a, b.to, last) ||
    onSegment(b, a.from, start) ||
    onSegment(b, a.to, end)
  );
}

/** The solid eligibility rule for both the editor and the kernel boundary. */
export function profileIssue({ curves, open }: Pick<Profile, "curves" | "open">): ProfileIssue | undefined {
  if (open) return "open";
  const first = curves[0];
  if (!first) return "degenerate";
  if (first.kind === "circle") return circleIssue(first, curves.length);
  if (curves.length < 3 || !curves.every((curve) => curve.kind === "line")) return "degenerate";
  return lineIssue(curves, first);
}

function circleIssue({ centre, radius }: Extract<Curve, { kind: "circle" }>, count: number): ProfileIssue | undefined {
  return count === 1 && finite(centre) && Number.isFinite(radius) && radius > 0 ? undefined : "degenerate";
}

function lineIssue(curves: readonly LineCurve[], first: LineCurve): ProfileIssue | undefined {
  if (curves.some(({ from, to }) => !usableLine(from, to))) return "degenerate";
  if (curves.some(({ from }, index) => length(difference(from, (curves.at(index - 1) ?? first).to)) >= SAME))
    return "open";
  return contactIssue(curves, first) ?? areaIssue(curves, first.from);
}

function contactIssue(curves: readonly LineCurve[], first: LineCurve): ProfileIssue | undefined {
  for (const [index, line] of curves.entries()) {
    if (retraces(line, curves[index + 1] ?? first)) return "degenerate";
    for (let other = index + 2; other < curves.length; other++) {
      if (index === 0 && other === curves.length - 1) continue;
      const edge = curves[other];
      if (edge && touches(line, edge)) return "crossing";
    }
  }
  return undefined;
}

/** Adjacent edges can meet, but cannot retrace one another. */
function retraces(line: LineCurve, next: LineCurve) {
  return dot(direction(line), direction(next)) < 0 && (onLine(side(line, next.to)) || onLine(side(next, line.from)));
}

function areaIssue(curves: readonly LineCurve[], origin: Flat): ProfileIssue | undefined {
  // Work relative to the first vertex so translating the same sketch does not change its area.
  const twiceArea = curves.reduce(
    (sum, { from, to }) => sum + cross(difference(from, origin), difference(to, origin)),
    0,
  );
  const perimeter = curves.reduce((sum, { from, to }) => sum + length(difference(to, from)), 0);
  return Number.isFinite(twiceArea) && Math.abs(twiceArea) > SAME * perimeter ? undefined : "degenerate";
}
