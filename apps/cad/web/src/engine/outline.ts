import type { Vec3 } from "occt-wasm";
import type { Curve, Point, Profile } from "./engine";
import { planeAxes } from "./face-frame";

/** Places closer than this are the same, in millimetres. */
export const SAME = 1e-6;

const worldOrigin: Point = [0, 0, 0];

/** The way an outline is extruded. */
export function directionOf({ plane, frame }: Pick<Profile, "plane" | "frame">): Vec3 {
  const [x, y, z] = frame?.normal ?? planeAxes[plane][2];
  return { x, y, z };
}

/** A place on the profile's plane, in space. */
export function onPlane(
  { plane, offset, frame }: Pick<Profile, "plane" | "offset" | "frame">,
  [right, up]: readonly [number, number],
): Vec3 {
  const [u, v, w] = frame ? [frame.right, frame.up, frame.normal] : planeAxes[plane];
  const origin = frame?.origin ?? worldOrigin;
  const at = (axis: 0 | 1 | 2) => origin[axis] + u[axis] * right + v[axis] * up + w[axis] * offset;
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
