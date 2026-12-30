import { pointOnArc, reachesArc } from "./arc";
import { bezierContact } from "./bezier-contacts";
import type { ArcCurve, BezierCurve, Flat } from "./engine";
import { cross, difference, dot, length, offset, unit } from "./flat";
import { SAME } from "./outline";
import type { LineCurve, ProfileIssue } from "./profile";

function direction({ from, to }: LineCurve): Flat {
  const delta = difference(to, from);
  return unit(delta, length(delta));
}

function side(line: LineCurve, point: Flat) {
  return cross(direction(line), difference(point, line.from));
}

const oppositeSigns = (a: number, b: number) => (a < 0 && b > 0) || (a > 0 && b < 0);
const onLine = (distance: number) => Math.abs(distance) <= SAME;
const near = (a: Flat, b: Flat) => length(difference(a, b)) <= SAME;
const left = ([x, y]: Flat): Flat => [-y, x];

function onSegment({ from, to }: LineCurve, [x, y]: Flat, distance: number) {
  return (
    onLine(distance) &&
    x >= Math.min(from[0], to[0]) - SAME &&
    x <= Math.max(from[0], to[0]) + SAME &&
    y >= Math.min(from[1], to[1]) - SAME &&
    y <= Math.max(from[1], to[1]) + SAME
  );
}

function linesContact(a: LineCurve, b: LineCurve, join: Flat | undefined): ProfileIssue | undefined {
  if (join) {
    const [prior, next] = join === a.to ? [a, b] : [b, a];
    // Adjacent lines can meet, but cannot double back over one another.
    return doublesBack(prior, next) ? "degenerate" : undefined;
  }
  return linesIntersect(a, b) ? "crossing" : undefined;
}

function doublesBack(prior: LineCurve, next: LineCurve) {
  return dot(direction(prior), direction(next)) < 0 && (onLine(side(prior, next.to)) || onLine(side(next, prior.from)));
}

function linesIntersect(a: LineCurve, b: LineCurve) {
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

function lineArcHits(line: LineCurve, arc: ArcCurve, join: Flat | undefined): Flat[] {
  const along = direction(line);
  const centre = difference(arc.centre, line.from);
  const projection = dot(along, centre);
  const distance = Math.abs(cross(along, centre));
  if (distance > arc.radius + SAME) return [];
  // The intersections with a circle are symmetric about the projection of its centre.
  // For neighbours, use the known join to find the other hit, even near tangency.
  const half = Math.sqrt(Math.max(0, arc.radius - distance)) * Math.sqrt(arc.radius + distance);
  const hits = join
    ? [2 * projection - dot(along, difference(join, line.from))]
    : [projection - half, projection + half];
  const end = length(difference(line.to, line.from));
  const interior = hits
    .filter((at) => at >= -SAME && at <= end + SAME)
    .map((at) => offset(line.from, along, at))
    .filter((point) => reachesArc(arc, point));
  const ends = [line.from, line.to].filter((point) => onArc(arc, point));
  // Check authoritative endpoints as well: near a tangent the roots are ill-conditioned.
  const arcEnds = [arc.from, arc.to].filter((point) => onSegment(line, point, side(line, point)));
  return [...interior, ...ends, ...arcEnds];
}

const onArc = (arc: ArcCurve, point: Flat) =>
  Math.abs(length(difference(point, arc.centre)) - arc.radius) <= SAME && reachesArc(arc, point);

function circleHits(a: ArcCurve, b: ArcCurve, delta: Flat, span: number, join: Flat | undefined): Flat[] {
  const axis = unit(delta, span);
  const perpendicular = left(axis);
  if (join) {
    // The other intersection is the reflection of the join across the centres' axis.
    return [offset(join, perpendicular, -2 * dot(perpendicular, difference(join, a.centre)))];
  }
  const differenceOfRadii = a.radius - b.radius;
  const sumOfRadii = a.radius + b.radius;
  if (span > sumOfRadii + SAME || span < Math.abs(differenceOfRadii) - SAME) return [];
  const along = (span + (differenceOfRadii / span) * sumOfRadii) / 2;
  const middle = offset(a.centre, axis, along);
  const half = Math.sqrt(Math.max(0, a.radius - Math.abs(along))) * Math.sqrt(a.radius + Math.abs(along));
  return [offset(middle, perpendicular, -half), offset(middle, perpendicular, half)];
}

function unexpected(hits: readonly Flat[], joins: readonly Flat[]) {
  return hits.some((hit) => !joins.some((join) => near(hit, join)));
}

function overlaps(a: ArcCurve, b: ArcCurve) {
  // An endpoint in the interior proves overlap; a midpoint distinguishes identical
  // arcs from complementary arcs when they share both endpoints.
  return [a.from, a.to, pointOnArc(a, 0.5)].some(
    (point) => !near(point, b.from) && !near(point, b.to) && reachesArc(b, point),
  );
}

function arcsContact(a: ArcCurve, b: ArcCurve, joins: readonly Flat[]): ProfileIssue | undefined {
  const delta = difference(b.centre, a.centre);
  const span = length(delta);
  if (span <= SAME && Math.abs(a.radius - b.radius) <= SAME) return sameCircleContact(a, b, joins);
  if (joins.length === 2 || span === 0) return undefined;
  const ends = [
    ...[a.from, a.to].filter((point) => onArc(b, point)),
    ...[b.from, b.to].filter((point) => onArc(a, point)),
  ];
  if (unexpected(ends, joins)) return "crossing";
  const hits = circleHits(a, b, delta, span, joins[0]).filter((point) => reachesArc(a, point) && reachesArc(b, point));
  return unexpected(hits, joins) ? "crossing" : undefined;
}

function sameCircleContact(a: ArcCurve, b: ArcCurve, joins: readonly Flat[]): ProfileIssue | undefined {
  if (overlaps(a, b) || overlaps(b, a)) return "degenerate";
  const ends = [a.from, a.to].filter((point) => reachesArc(b, point));
  return unexpected(ends, joins) ? "crossing" : undefined;
}

function mixedContact(line: LineCurve, arc: ArcCurve, joins: readonly Flat[]): ProfileIssue | undefined {
  // A line and a circle can only meet twice. In a two-edge loop both hits are already the joins.
  if (joins.length === 2) return undefined;
  return unexpected(lineArcHits(line, arc, joins[0]), joins) ? "crossing" : undefined;
}

type Trimmed = LineCurve | ArcCurve | BezierCurve;

/** Neighbours can meet at their common endpoints, nowhere else. */
export function contactBetween(a: Trimmed, b: Trimmed, joins: readonly Flat[]): ProfileIssue | undefined {
  if (a.kind === "bezier" || b.kind === "bezier") return bezierContact(a, b, joins);
  if (a.kind === "line") return b.kind === "line" ? linesContact(a, b, joins[0]) : mixedContact(a, b, joins);
  return b.kind === "arc" ? arcsContact(a, b, joins) : mixedContact(b, a, joins);
}
