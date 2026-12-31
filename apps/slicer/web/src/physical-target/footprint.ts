import type { PointMm, PolygonMm } from "./catalog";

type Edge = readonly [PointMm, PointMm];
export const EDGE_MM = 0.001;

function difference([x, y]: PointMm, [a, b]: PointMm): PointMm {
  return [x - a, y - b];
}

function cross([x, y]: PointMm, [a, b]: PointMm) {
  return x * b - y * a;
}

function at([x, y]: PointMm, [dx, dy]: PointMm, t: number): PointMm {
  return [x + dx * t, y + dy * t];
}

function side(a: PointMm, b: PointMm, p: PointMm) {
  const edge = difference(b, a);
  const area = cross(edge, difference(p, a));
  return Math.abs(area) <= EDGE_MM * Math.hypot(...edge) ? 0 : Math.sign(area);
}

function onSegment([x, y]: PointMm, [a, b]: Edge) {
  return (
    x >= Math.min(a[0], b[0]) - EDGE_MM &&
    x <= Math.max(a[0], b[0]) + EDGE_MM &&
    y >= Math.min(a[1], b[1]) - EDGE_MM &&
    y <= Math.max(a[1], b[1]) + EDGE_MM
  );
}

function locate(point: PointMm, edges: readonly Edge[]) {
  let inside = false;
  const [x, y] = point;
  for (const [a, b] of edges) {
    if (side(a, b, point) === 0 && onSegment(point, [a, b])) return "boundary";
    if (a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1])) inside = !inside;
  }
  return inside ? "inside" : "outside";
}

function segmentParameter(a: PointMm, delta: PointMm, [c, d]: Edge) {
  const other = difference(d, c);
  const divisor = cross(delta, other);
  if (divisor === 0) return;
  const offset = difference(c, a);
  const t = cross(offset, other) / divisor;
  const u = cross(offset, delta) / divisor;
  return t > 0 && t < 1 && u >= 0 && u <= 1 ? t : undefined;
}

/** Intersections split an edge into intervals wholly on one side of a ring. */
function pointsAlong([a, b]: Edge, edges: readonly Edge[], accept: (point: PointMm) => boolean) {
  const delta = difference(b, a);
  const cuts = [0, 1];
  for (const edge of edges) {
    const t = segmentParameter(a, delta, edge);
    if (t !== undefined) cuts.push(t);
  }
  cuts.sort((a, b) => a - b);
  let previous = 0;
  for (const t of cuts) {
    if (t > previous && !accept(at(a, delta, (t + previous) / 2))) return false;
    previous = t;
  }
  return true;
}

function ring(points: PolygonMm): Edge[] {
  let previous = points[points.length - 1] ?? points[0];
  return points.map((point) => {
    const edge = [previous, point] as const;
    previous = point;
    return edge;
  });
}

export function footprint(outline: PolygonMm, keepOuts: readonly PolygonMm[]) {
  const border = ring(outline);
  const exclusions = keepOuts.map(ring);
  const edges = border.concat(...exclusions);
  const allowed = (point: PointMm) =>
    locate(point, border) !== "outside" && exclusions.every((cut) => locate(point, cut) !== "inside");
  return (a: PointMm, b: PointMm, c: PointMm) => {
    if (!allowed(a) || !allowed(b) || !allowed(c)) return false;
    const triangle = ring([a, b, c]);
    if (!triangle.every((edge) => pointsAlong(edge, edges, allowed))) return false;
    if (cross(difference(b, a), difference(c, a)) === 0) return true;
    // A boundary can enter a triangle without crossing its edges (e.g. a hole
    // wholly covered by a face). Check interiors in both directions.
    return (
      allowed([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]) &&
      edges.every((edge) => pointsAlong(edge, triangle, (point) => locate(point, triangle) !== "inside"))
    );
  };
}
