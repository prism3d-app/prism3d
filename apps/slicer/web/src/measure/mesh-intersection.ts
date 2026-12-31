import type { Vector } from "@prism3d/shared/viewport";
import type { Triangle } from "./mesh-triangles";

export interface SightLine {
  readonly at: Vector;
  readonly toward: Vector;
}

/** Two-sided Möller–Trumbore intersection. The signed parameter increases toward the viewer. */
export function intersectTriangle({ at, toward }: SightLine, points: Triangle): number | null {
  // This also runs in the dense mesh fallback: read coordinates directly without allocating vectors.
  const a = points[0];
  const b = points[1];
  const c = points[2];
  const dx = toward[0];
  const dy = toward[1];
  const dz = toward[2];
  const abX = b[0] - a[0];
  const abY = b[1] - a[1];
  const abZ = b[2] - a[2];
  const acX = c[0] - a[0];
  const acY = c[1] - a[1];
  const acZ = c[2] - a[2];
  const acrossX = dy * acZ - dz * acY;
  const acrossY = dz * acX - dx * acZ;
  const acrossZ = dx * acY - dy * acX;
  const determinant = abX * acrossX + abY * acrossY + abZ * acrossZ;
  if (determinant === 0) return null;
  const fromX = at[0] - a[0];
  const fromY = at[1] - a[1];
  const fromZ = at[2] - a[2];
  const u = (fromX * acrossX + fromY * acrossY + fromZ * acrossZ) / determinant;
  if (u < 0 || u > 1) return null;
  const alongX = fromY * abZ - fromZ * abY;
  const alongY = fromZ * abX - fromX * abZ;
  const alongZ = fromX * abY - fromY * abX;
  const v = (dx * alongX + dy * alongY + dz * alongZ) / determinant;
  if (v < 0 || u + v > 1) return null;
  const depth = (acX * alongX + acY * alongY + acZ * alongZ) / determinant;
  return Number.isFinite(depth) ? depth : null;
}
