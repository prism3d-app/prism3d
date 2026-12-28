import type { ContourPoint } from "./contours";
import { type PlanePoint, turn } from "./frame";

interface Bounds {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

interface Edge extends Bounds {
  readonly a: PlanePoint;
  readonly b: PlanePoint;
}

interface Ring extends Bounds {
  readonly anchor: PlanePoint;
  readonly points: readonly ContourPoint[];
  readonly area: number;
}

interface Region {
  readonly outer: readonly ContourPoint[];
  readonly holes: (readonly ContourPoint[])[];
}

function edgeOf(a: PlanePoint, b: PlanePoint): Edge {
  return {
    a,
    b,
    left: Math.min(a[0], b[0]),
    bottom: Math.min(a[1], b[1]),
    right: Math.max(a[0], b[0]),
    top: Math.max(a[1], b[1]),
  };
}

function doublesBack(a: PlanePoint, b: PlanePoint, c: PlanePoint) {
  if (turn(a, b, c) !== 0) return false;
  return (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0;
}

function degenerateEdge(before: PlanePoint, from: PlanePoint, to: PlanePoint) {
  return (from[0] === to[0] && from[1] === to[1]) || doublesBack(before, from, to);
}

function ringOf(points: readonly ContourPoint[], edges: Edge[]): Ring | undefined {
  const anchor = points[0]?.flat;
  let before = points.at(-2)?.flat;
  let from = points.at(-1)?.flat;
  if (!anchor || !before || !from) return undefined;
  let left = Infinity;
  let bottom = Infinity;
  let right = -Infinity;
  let top = -Infinity;
  let twiceArea = 0;
  for (const { flat: to } of points) {
    if (degenerateEdge(before, from, to)) return undefined;
    edges.push(edgeOf(from, to));
    left = Math.min(left, to[0]);
    bottom = Math.min(bottom, to[1]);
    right = Math.max(right, to[0]);
    top = Math.max(top, to[1]);
    twiceArea += turn(anchor, from, to);
    [before, from] = [from, to];
  }
  if (!twiceArea) return undefined;
  return { anchor, points, area: Math.abs(twiceArea) / 2, left, bottom, right, top };
}

function edgesMeet(first: Edge, second: Edge) {
  const { a, b } = first;
  const { a: c, b: d } = second;
  // Adjacent edges may meet at their shared vertex; overlaps there were checked in ringOf.
  if (b === c || a === d) return false;
  if (first.top < second.bottom || second.top < first.bottom) return false;
  return turn(a, b, c) * turn(a, b, d) <= 0 && turn(c, d, a) * turn(c, d, b) <= 0;
}

function simpleBoundaries(edges: Edge[]) {
  // A sweep of the x bounds avoids most comparisons; the slice budget also bounds
  // the worst case when many bounds overlap.
  edges.sort((a, b) => a.left - b.left);
  for (const [index, edge] of edges.entries()) {
    for (let i = index + 1; i < edges.length; i++) {
      const next = edges[i];
      if (!next || next.left > edge.right) break;
      if (edgesMeet(edge, next)) return false;
    }
  }
  return true;
}

function inBounds(ring: Ring, [x, y]: PlanePoint) {
  return x > ring.left && x < ring.right && y > ring.bottom && y < ring.top;
}

function contains(ring: Ring, at: PlanePoint) {
  if (!inBounds(ring, at)) return false;
  const [x, y] = at;
  let previous = ring.points.at(-1)?.flat;
  let inside = false;
  if (!previous) return false;
  for (const { flat } of ring.points) {
    const [bx, by] = flat;
    const [ax, ay] = previous;
    const straddlesRay = ay > y !== by > y;
    if (straddlesRay && x < ax + ((bx - ax) * (y - ay)) / (by - ay)) inside = !inside;
    previous = flat;
  }
  return inside;
}

export function materialRegions(loops: readonly (readonly ContourPoint[])[]): Region[] | undefined {
  const edges: Edge[] = [];
  const rings: Ring[] = [];
  for (const points of loops) {
    const ring = ringOf(points, edges);
    if (!ring) return undefined;
    rings.push(ring);
  }
  if (!simpleBoundaries(edges)) return undefined;

  // Non-touching simple contours are nested or disjoint. The smallest enclosing
  // ring is the parent, and material alternates at each depth regardless of winding.
  rings.sort((a, b) => b.area - a.area);
  const classified: { readonly ring: Ring; readonly fill: Region | null }[] = [];
  const regions: Region[] = [];
  for (const ring of rings) {
    const parent = classified.findLast((candidate) => contains(candidate.ring, ring.anchor));
    if (parent?.fill) {
      parent.fill.holes.push(ring.points);
      classified.push({ ring, fill: null });
    } else {
      const fill = { outer: ring.points, holes: [] };
      regions.push(fill);
      classified.push({ ring, fill });
    }
  }
  return regions;
}
