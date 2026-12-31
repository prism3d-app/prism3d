import type { Geometry, Transform, Vector } from "@prism3d/shared/viewport";
import { place, subtract } from "../../../../../shared/web/src/viewport/geometry";

export type Triangle = readonly [Vector, Vector, Vector];
export type Segment = readonly [Vector, Vector];

// Below this sine of the corner angle, a skinny triangle is not a reliable plane.
const MIN_NORMAL_SINE = 1e-8;

export const cross = ([x, y, z]: Vector, [a, b, c]: Vector): Vector => [y * c - z * b, z * a - x * c, x * b - y * a];
export const cornerCount = ({ points, triangles }: Geometry) => triangles?.length ?? points.length / 3;
export const cornerOffset = (triangles: Geometry["triangles"], corner: number) => 3 * (triangles?.[corner] ?? corner);

function cornerPoint({ points, triangles }: Geometry, corner: number): Vector {
  const index = cornerOffset(triangles, corner);
  return [points[index] ?? NaN, points[index + 1] ?? NaN, points[index + 2] ?? NaN];
}

export function triangleAt(geometry: Geometry, firstCorner: number): Triangle {
  return [
    cornerPoint(geometry, firstCorner),
    cornerPoint(geometry, firstCorner + 1),
    cornerPoint(geometry, firstCorner + 2),
  ];
}

export function placeTriangle(points: Triangle, transform?: Transform): Triangle {
  if (!transform) return points;
  const [a, b, c] = points;
  return [place(a, transform), place(b, transform), place(c, transform)];
}

export function triangleNormal([a, b, c]: Triangle): Vector | null {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const [x, y, z] = cross(ab, ac);
  const length = Math.hypot(x, y, z);
  const edgeLengths = Math.hypot(...ab) * Math.hypot(...ac);
  return length > MIN_NORMAL_SINE * edgeLengths ? [x / length, y / length, z / length] : null;
}
