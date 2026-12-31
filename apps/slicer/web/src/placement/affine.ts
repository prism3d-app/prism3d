import {
  type Bounds,
  corners,
  IDENTITY,
  place,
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
