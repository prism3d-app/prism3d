import type { FaceFrame, Plane, Point } from "./engine";

/** Right, up and normal for each origin plane. */
export const planeAxes: Readonly<Record<Plane, readonly [Point, Point, Point]>> = {
  xy: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  xz: [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0],
  ],
  yz: [
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 0],
  ],
};

/** Pick an orientation seed once, preferring XY, XZ, then YZ on a tie. */
export function closestPlane([x, y, z]: Point): Plane {
  const [alongX, alongY, alongZ] = [Math.abs(x), Math.abs(y), Math.abs(z)];
  if (alongZ >= alongX && alongZ >= alongY) return "xy";
  return alongY >= alongX ? "xz" : "yz";
}

/** The seed's across axis is too nearly parallel to the normal to preserve a usable orientation. */
const MIN_ACROSS = 1e-8;

const scale = ([x, y, z]: Point, by: number): Point => [x * by + 0, y * by + 0, z * by + 0];
const dot = ([x, y, z]: Point, [a, b, c]: Point) => x * a + y * b + z * c;
const cross = ([x, y, z]: Point, [a, b, c]: Point): Point => [y * c - z * b + 0, z * a - x * c + 0, x * b - y * a + 0];

export function faceFrame(plane: Plane, normal: Point, point: Point): FaceFrame | undefined {
  const magnitude = Math.hypot(...normal);
  if (!Number.isFinite(magnitude) || magnitude === 0) return undefined;
  const outward = scale(normal, 1 / magnitude);
  // The two cross products project the seed's right axis into the plane without subtracting nearly equal vectors.
  const upAcross = cross(outward, planeAxes[plane][0]);
  const acrossLength = Math.hypot(...upAcross);
  if (!(acrossLength >= MIN_ACROSS)) return undefined;
  const up = scale(upAcross, 1 / acrossLength);
  const right = cross(up, outward);
  // Anchor to world zero, not the face's centre or UV origin, which can move when the face is trimmed.
  const origin = scale(outward, dot(point, outward));
  return origin.every(Number.isFinite) ? { origin, right, up, normal: outward } : undefined;
}
