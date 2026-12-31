import type { Bounds, Geometry, Transform } from "@prism3d/shared/viewport";

/** Only the referenced vertices are drawable. An already-aligned box cannot be rotated exactly. */
export function placedMeshBounds(
  { points, triangles }: Geometry,
  [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz], [ox, oy, oz]]: Transform,
): Bounds | null {
  const count = triangles?.length ?? points.length / 3;
  if (!count) return null;
  let xmin = Infinity;
  let ymin = Infinity;
  let zmin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  let zmax = -Infinity;
  for (let i = 0; i < count; i++) {
    const at = (triangles?.[i] ?? i) * 3;
    const a = points[at] ?? NaN;
    const b = points[at + 1] ?? NaN;
    const c = points[at + 2] ?? NaN;
    const x = a * xx + b * yx + c * zx + ox;
    const y = a * xy + b * yy + c * zy + oy;
    const z = a * xz + b * yz + c * zz + oz;
    xmin = Math.min(xmin, x);
    ymin = Math.min(ymin, y);
    zmin = Math.min(zmin, z);
    xmax = Math.max(xmax, x);
    ymax = Math.max(ymax, y);
    zmax = Math.max(zmax, z);
  }
  return [
    [xmin, ymin, zmin],
    [xmax, ymax, zmax],
  ];
}
