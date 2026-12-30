import type { Design } from "../design/design";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { radialPoint } from "../engine/arc";
import type { FaceFrame, Plane, Point } from "../engine/engine";
import { planeAxes } from "../engine/face-frame";

/** The first sketch version that can move or tilt its base plane. */
export const PLANE_SKETCH_VERSION = 10;

export const tiltAxes = ["across", "up"] as const;

/**
 * Where a sketch plane is, relative to its base plane. The base plane first turns about one of
 * its own two axes, through the design origin, and then moves along its turned direction.
 */
export type Placement<T> = {
  /** How far the turned plane is moved along its own direction. */
  readonly distance: T;
  /** The right-handed turn about the axis, in degrees. */
  readonly angle: T;
  readonly axis: (typeof tiltAxes)[number];
};

export const placementField = {
  kind: "group",
  optional: true,
  fields: {
    distance: { kind: "formula", of: "length" },
    angle: { kind: "formula", of: "angle" },
    axis: { kind: "choice", from: tiltAxes },
  },
} as const;

const mix = (a: Point, b: Point, [c, s]: readonly [number, number]): Point => [
  a[0] * c + b[0] * s + 0,
  a[1] * c + b[1] * s + 0,
  a[2] * c + b[2] * s + 0,
];

/** The axes and origin of a moved or tilted base plane. Quarter turns stay exact. */
export function placedFrame(plane: Plane, { distance, angle, axis }: Placement<number>): FaceFrame | undefined {
  const [right, up, normal] = planeAxes[plane];
  const [c, s] = radialPoint([0, 0], 1, angle);
  // Across × up is the plane's direction, so up turns toward it about across, and it turns toward across about up.
  const frame =
    axis === "across"
      ? { right, up: mix(up, normal, [c, s]), normal: mix(normal, up, [c, -s]) }
      : { right: mix(right, normal, [c, -s]), up, normal: mix(normal, right, [c, s]) };
  // Nothing is added to the direction here; `mix` only scales it.
  const origin = mix(frame.normal, frame.normal, [distance, 0]);
  return [...origin, c, s].every(Number.isFinite) ? { ...frame, origin } : undefined;
}

export function readPlacement({ distance, angle, axis }: Placement<string>, design: Design) {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const moved = evaluate(distance, "length", parameters.values);
  const turned = evaluate(angle, "angle", parameters.values);
  return moved.ok && turned.ok ? { distance: moved.value, angle: turned.value, axis } : undefined;
}

/** A plane that is neither moved nor turned is its base plane, and needs nothing saved. */
export const isPlaced = ({ distance, angle }: Placement<number>) => distance !== 0 || angle % 360 !== 0;
