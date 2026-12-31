import {
  type Bounds,
  corners,
  dot,
  IDENTITY,
  place,
  subtract,
  type Transform,
  unionBounds,
} from "../../../../../shared/web/src/viewport/geometry";

/** Compose a plate-space edit after the existing affine placement. */
export function composePlacement(outer: Transform, [x, y, z, origin]: Transform): Transform {
  const linear: Transform = [outer[0], outer[1], outer[2], IDENTITY[3]];
  return [place(x, linear), place(y, linear), place(z, linear), place(origin, outer)];
}

export function correctedBounds(bounds: Bounds | null, correction: Transform | undefined) {
  if (!bounds || !correction) return bounds;
  let result: Bounds | null = null;
  for (const corner of corners(bounds)) {
    const point = place(corner, correction);
    result = result ? unionBounds(result, [point, point]) : [point, point];
  }
  return result;
}

export function invertPlacement([x, y, z, origin]: Transform): Transform | undefined {
  const row = ([a, b, c]: Transform[0], [d, e, f]: Transform[0]): Transform[0] => [
    b * f - c * e,
    c * d - a * f,
    a * e - b * d,
  ];
  const a = row(y, z);
  const b = row(z, x);
  const c = row(x, y);
  const determinant = dot(x, a);
  if (!Number.isFinite(determinant) || determinant === 0) return;
  const column = (i: 0 | 1 | 2): Transform[0] => [a[i] / determinant, b[i] / determinant, c[i] / determinant];
  const inverse: Transform = [column(0), column(1), column(2), IDENTITY[3]];
  return [inverse[0], inverse[1], inverse[2], subtract(IDENTITY[3], place(origin, inverse))];
}
