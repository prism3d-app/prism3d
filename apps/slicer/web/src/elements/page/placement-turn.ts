import type { Transform, Vector } from "@prism3d/shared/viewport";
import { composePlacement } from "../../placement/affine";
import { rotation } from "../../placement/transform-selection";

function degrees(angle: number) {
  const result = (angle * 180) / Math.PI;
  return Math.abs(result) < 1e-10 ? 0 : result;
}

/** Recover the inspector's XYZ convention (Rz Ry Rx) from a plate-space orientation. */
function inspectorAngles([[xx, xy, xz], [yx, yy, yz], [, , zz]]: Transform): Vector {
  const horizontal = Math.hypot(xx, xy);
  const y = degrees(Math.atan2(-xz, horizontal));
  // At the yaw singularity one of X/Z is arbitrary. Fix X to zero.
  return horizontal > 1e-10
    ? [degrees(Math.atan2(yz, zz)), y, degrees(Math.atan2(xy, xx))]
    : [0, y, degrees(Math.atan2(-yx, yy))];
}

export function turnOnPlate(current: Vector, delta: Vector): Vector {
  return inspectorAngles(composePlacement(rotation(delta), rotation(current)));
}
