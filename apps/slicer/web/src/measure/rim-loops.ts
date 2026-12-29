import type { Vector } from "@prism3d/shared/viewport";
import type { OutlineSegment } from "./planar-region";

interface Link {
  readonly edge: OutlineSegment;
  readonly next: Vector;
}

export interface RimLoop {
  readonly vertices: readonly Vector[];
  readonly segments: readonly OutlineSegment[];
}

// World-space endpoints are transformed independently, but the same placed point
// always has the same key. Never weld nearby points into an apparently closed rim.
const keyOf = (point: Vector) => point.join(",");

function linksOf(outline: readonly OutlineSegment[]) {
  const links = new Map<string, Link[]>();
  for (const edge of outline) {
    const [a, b] = edge.ends;
    for (const [from, next] of [
      [a, b],
      [b, a],
    ] as const) {
      const key = keyOf(from);
      const ends = links.get(key) ?? [];
      ends.push({ edge, next });
      links.set(key, ends);
    }
  }
  return links;
}

function walk(start: OutlineSegment, links: ReadonlyMap<string, readonly Link[]>, visited: Set<OutlineSegment>) {
  const vertices = [start.ends[0]];
  const segments = [start];
  visited.add(start);
  const first = keyOf(start.ends[0]);
  let next = start.ends[1];
  let incoming = start;
  while (keyOf(next) !== first) {
    const ends = links.get(keyOf(next));
    const link = ends?.find(({ edge }) => edge !== incoming);
    if (!link || visited.has(link.edge)) return null;
    vertices.push(next);
    segments.push(link.edge);
    visited.add(link.edge);
    incoming = link.edge;
    next = link.next;
  }
  return { vertices, segments };
}

/** Disjoint, closed, unbranched loops on a placed planar patch, including hole rims. */
export function rimLoops(outline: readonly OutlineSegment[]): readonly RimLoop[] {
  const links = linksOf(outline);
  if ([...links.values()].some(({ length }) => length !== 2)) return [];
  const visited = new Set<OutlineSegment>();
  const loops: RimLoop[] = [];
  for (const segment of outline) {
    if (visited.has(segment)) continue;
    const loop = walk(segment, links, visited);
    if (!loop) return [];
    loops.push(loop);
  }
  return loops;
}
