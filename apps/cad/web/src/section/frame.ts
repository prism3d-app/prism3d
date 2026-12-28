import type { Vector } from "@prism3d/shared/viewport";
import { along, dot } from "./plane";

export type PlanePoint = readonly [x: number, y: number];

// OCCT can give adjacent faces slightly different copies of the same seam.
export const SEAM_TOLERANCE_MM = 0.00001;
const UNIT_NORMAL_TOLERANCE = 0.000001;

export interface SectionFrame {
  readonly distance: (point: Vector) => number;
  readonly snap: (point: Vector) => Vector;
  readonly flatten: (point: Vector, origin: Vector) => PlanePoint;
}

function cross([x, y, z]: Vector, [a, b, c]: Vector): Vector {
  return [y * c - z * b, z * a - x * c, x * b - y * a];
}

function divide([x, y, z]: Vector, length: number): Vector {
  return [x / length, y / length, z / length];
}

export function sectionFrame(normal: Vector, offset: number): SectionFrame | undefined {
  const length = Math.hypot(...normal);
  if (!Number.isFinite(length) || Math.abs(length - 1) > UNIT_NORMAL_TOLERANCE || !Number.isFinite(offset))
    return undefined;

  const unit = divide(normal, length);
  const planeOffset = offset / length;
  const across = cross(Math.abs(unit[0]) > 0.5 ? [0, 1, 0] : [1, 0, 0], unit);
  const xAxis = divide(across, Math.hypot(...across));
  const yAxis = cross(unit, xAxis);
  const distance = (point: Vector) => dot(point, unit) - planeOffset;
  return {
    distance,
    snap: (point) => along(point, unit, -distance(point)),
    flatten([x, y, z], [a, b, c]) {
      const local: Vector = [x - a, y - b, z - c];
      return [dot(local, xAxis), dot(local, yAxis)];
    },
  };
}

export function turn([ax, ay]: PlanePoint, [bx, by]: PlanePoint, [cx, cy]: PlanePoint) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}
