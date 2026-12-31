import type { Bounds, Transform, Vector, ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY, place } from "../../../../../shared/web/src/viewport/geometry";
import { placedMeshBounds } from "../open/placed-mesh-bounds";
import type { PointMm, PrintVolume } from "./catalog";
import { EDGE_MM, footprint } from "./footprint";

type Fit = "inside" | "outside" | "unverified";

function boundsOfOutline(points: readonly PointMm[]) {
  const x = points.map(([x]) => x);
  const y = points.map(([, y]) => y);
  return { left: Math.min(...x), right: Math.max(...x), front: Math.min(...y), back: Math.max(...y) };
}

function rectangle(points: readonly PointMm[], { left, right, front, back }: ReturnType<typeof boundsOfOutline>) {
  return (
    points.length === 4 &&
    points.every(([x, y], i) => {
      const next = points[(i + 1) % 4];
      return next && (x === left || x === right) && (y === front || y === back) && (x === next[0]) !== (y === next[1]);
    })
  );
}

function vertex({ points, triangles }: ViewBody["geometry"], corner: number, transform: Transform): Vector {
  const i = (triangles?.[corner] ?? corner) * 3;
  return place([points[i] ?? NaN, points[i + 1] ?? NaN, points[i + 2] ?? NaN], transform);
}

function fitsFootprint({ geometry, transform = IDENTITY }: ViewBody, inside: ReturnType<typeof footprint>) {
  const limit = geometry.triangles?.length ?? geometry.points.length / 3;
  for (let corner = 0; corner < limit; corner += 3) {
    const [ax, ay] = vertex(geometry, corner, transform);
    const [bx, by] = vertex(geometry, corner + 1, transform);
    const [cx, cy] = vertex(geometry, corner + 2, transform);
    if (!inside([ax, ay], [bx, by], [cx, cy])) return false;
  }
  return true;
}

function containsBounds([low, high]: Bounds, [min, max]: Bounds) {
  return (
    low[0] >= min[0] - EDGE_MM &&
    low[1] >= min[1] - EDGE_MM &&
    low[2] >= min[2] - EDGE_MM &&
    high[0] <= max[0] + EDGE_MM &&
    high[1] <= max[1] + EDGE_MM &&
    high[2] <= max[2] + EDGE_MM
  );
}

/** Check the actual placed mesh, in machine millimetres with Z=0 at the plate. */
export function volumeFit({ outlineMm, keepOutsMm, heightMm }: PrintVolume) {
  const box = boundsOfOutline(outlineMm);
  const limits: Bounds = [
    [box.left, box.front, 0],
    [box.right, box.back, heightMm],
  ];
  const inside = !keepOutsMm.length && rectangle(outlineMm, box) ? undefined : footprint(outlineMm, keepOutsMm);
  return (body: ViewBody, knownBounds?: Bounds | null): Fit => {
    const bounds = knownBounds ?? placedMeshBounds(body.geometry, body.transform ?? IDENTITY);
    if (!bounds?.every((point) => point.every(Number.isFinite))) return "unverified";
    if (!containsBounds(bounds, limits)) return "outside";
    return inside && !fitsFootprint(body, inside) ? "outside" : "inside";
  };
}
