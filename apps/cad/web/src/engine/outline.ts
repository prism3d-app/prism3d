import type { Vec3 } from "occt-wasm";
import type { Curve, Plane, Point, Profile } from "./engine";

/** Places closer than this are the same, in millimetres. */
export const SAME = 1e-6;

/** Each plane's right, up and own direction. */
const planes: Readonly<Record<Plane, readonly [Point, Point, Point]>> = {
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

/** The way an outline is extruded. */
export function directionOf({ plane }: Pick<Profile, "plane">): Vec3 {
  const [x, y, z] = planes[plane][2];
  return { x, y, z };
}

/** A place on the profile's plane, in space. */
export function onPlane(
  { plane, offset }: Pick<Profile, "plane" | "offset">,
  [right, up]: readonly [number, number],
): Vec3 {
  const [u, v, w] = planes[plane];
  const at = (axis: 0 | 1 | 2) => u[axis] * right + v[axis] * up + w[axis] * offset;
  return { x: at(0), y: at(1), z: at(2) };
}

export const middleOf = (curve: Curve): readonly [number, number] =>
  curve.kind === "circle" ? curve.centre : [(curve.from[0] + curve.to[0]) / 2, (curve.from[1] + curve.to[1]) / 2];

/** One circle, or lines that each start where the one before ended. */
export function isClosed(curves: readonly Curve[]) {
  if (curves.length === 1) return curves[0]?.kind === "circle";
  return curves.every((curve, at) => {
    const before = curves.at(at - 1);
    if (curve.kind !== "line" || before?.kind !== "line") return false;
    return Math.hypot(curve.from[0] - before.to[0], curve.from[1] - before.to[1]) < SAME;
  });
}
