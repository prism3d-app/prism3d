import type { Sight, Vector } from "@prism3d/shared/viewport";

export type CanvasPoint = readonly [number, number];

/** Translate in plate XY. Near edge-on, use the visible in-plane direction rather than amplify tiny vertical motion. */
export function dragInPlate(sight: Sight, from: CanvasPoint, to: CanvasPoint): Vector {
  const [tx, ty, tz] = sight.toward;
  if (Math.abs(tz) >= 0.15) {
    const [x, y, z] = sight.under(...from);
    const [a, b, c] = sight.under(...to);
    const depth = (z - c) / tz;
    return [a - x + depth * tx, b - y + depth * ty, 0];
  }
  const length = Math.hypot(tx, ty);
  const x = ty / length;
  const y = -tx / length;
  const [left, top] = sight.place([0, 0, 0]);
  const [right, bottom] = sight.place([x, y, 0]);
  const along = ((to[0] - from[0]) * (right - left) + (to[1] - from[1]) * (bottom - top)) / sight.scale ** 2;
  return [x * along, y * along, 0];
}
