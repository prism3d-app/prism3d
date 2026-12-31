import type { Geometry, Vector, ViewBody } from "@prism3d/shared/viewport";
import { dot, IDENTITY, subtract } from "../../../../../shared/web/src/viewport/geometry";
import { cornerCount, cross, placeTriangle, type Triangle, triangleAt } from "../measure/mesh-triangles";

// Three placed vertices, outward unit normal, and area in square millimetres.
export const FACET = 13;
export const MAX_TURN_FACETS = 300_000;

interface Surface {
  readonly facets: Float64Array;
  readonly end: number;
}

export function turnFacetCount(bodies: readonly ViewBody[]) {
  return bodies.reduce((count, { geometry }) => count + cornerCount(geometry) / 3, 0);
}

function facet([a, b, c]: Triangle) {
  const crossProduct = cross(subtract(b, a), subtract(c, a));
  const twiceArea = Math.hypot(...crossProduct);
  return { crossProduct, twiceArea };
}

function closedSurface(area: number, net: Vector, volume: number, extent: number) {
  // Refuse obviously open, degenerate, or inconsistently wound leaves. These
  // balance checks are not a watertightness or manifold certification.
  return area > 0 && Math.hypot(...net) <= area * 1e-5 && Math.abs(volume) > area * extent * 1e-9;
}

function leafCorners(geometry: Geometry) {
  const count = cornerCount(geometry);
  return !geometry.lines && count > 0 && count % 3 === 0 ? count : undefined;
}

function appendLeaf(surface: Float64Array, start: number, { geometry, transform = IDENTITY }: ViewBody) {
  const count = leafCorners(geometry);
  if (count === undefined) return;
  let end = start;
  let origin: Vector | undefined;
  let volume = 0;
  let extent = 0;
  let area = 0;
  let netX = 0;
  let netY = 0;
  let netZ = 0;
  for (let at = 0; at < count; at += 3) {
    const points = placeTriangle(triangleAt(geometry, at), transform);
    const {
      crossProduct: [x, y, z],
      twiceArea,
    } = facet(points);
    if (!Number.isFinite(twiceArea)) return;
    if (!twiceArea) continue;
    origin ??= points[0];
    const delta = subtract(points[0], origin);
    extent = Math.max(extent, Math.hypot(...delta));
    volume += dot(delta, [x, y, z]);
    area += twiceArea;
    netX += x;
    netY += y;
    netZ += z;
    surface.set(points[0], end);
    surface.set(points[1], end + 3);
    surface.set(points[2], end + 6);
    surface[end + 9] = x / twiceArea;
    surface[end + 10] = y / twiceArea;
    surface[end + 11] = z / twiceArea;
    surface[end + 12] = twiceArea / 2;
    end += FACET;
  }
  if (!closedSurface(area, [netX, netY, netZ], volume, extent)) return;
  if (volume < 0) flipNormals(surface, start, end);
  return end;
}

function flipNormals(surface: Float64Array, start: number, end: number) {
  // Mirrored transforms or a consistently reversed source flip the signed volume.
  for (let at = start + 9; at < end; at += FACET) {
    surface[at] = -(surface[at] ?? 0);
    surface[at + 1] = -(surface[at + 1] ?? 0);
    surface[at + 2] = -(surface[at + 2] ?? 0);
  }
}

export function turnSurface(bodies: readonly ViewBody[]): Surface | undefined {
  const count = turnFacetCount(bodies);
  if (!Number.isInteger(count) || count <= 0 || count > MAX_TURN_FACETS) return;
  const facets = new Float64Array(count * FACET);
  let end = 0;
  for (const body of bodies) {
    const used = appendLeaf(facets, end, body);
    if (used === undefined) return;
    end = used;
  }
  return { facets, end };
}
