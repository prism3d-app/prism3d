import type { Design } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { radialPoint } from "../engine/arc";
import type { Flat, Plane } from "../engine/engine";
import { difference, length } from "../engine/flat";
import { SAME } from "../engine/outline";
import { type LineCurve, profileIssue } from "../engine/profile";

export type PolygonAt<T> = {
  readonly shape: "polygon";
  readonly plane: Plane;
  /** The centre, in the sketch plane. */
  readonly x: T;
  readonly y: T;
  readonly sides: T;
  /** Distance from the centre to a corner. */
  readonly radius: T;
  /** Signed angle from the plane's positive x axis to the first corner, in degrees. */
  readonly angle: T;
};

export type PolygonShape = PolygonAt<number> & { readonly curves: readonly LineCurve[] };

export const MIN_POLYGON_SIDES = 3;
export const MAX_POLYGON_SIDES = 64;

export function invalidPolygon(input: Input): string | undefined {
  const required = ["sides", "radius", "angle"];
  return [...required, "width", "height", "diameter", "spacing", "segments", "close", "rounds"].find(
    (key) => Object.hasOwn(input, key) !== required.includes(key),
  );
}

function corner(centre: Flat, radius: number, angle: number): Flat | undefined {
  const offset = radialPoint([0, 0], radius, angle);
  const point: Flat = [centre[0] + offset[0], centre[1] + offset[1]];
  // Even distinct corners can lose the specified radius or angle at a large centre.
  return length(difference(difference(point, centre), offset)) <= SAME ? point : undefined;
}

function closedSides(centre: Flat, sides: number, radius: number, angle: number): readonly LineCurve[] | undefined {
  // Reduce the angle before adding the increments, so they cannot disappear at a large angle.
  const start = angle % 360;
  const first = corner(centre, radius, start);
  if (!first) return undefined;
  const curves: LineCurve[] = [];
  let from = first;
  for (let side = 1; side <= sides; side++) {
    const to = side === sides ? first : corner(centre, radius, start + (360 * side) / sides);
    if (!to) return undefined;
    curves.push({ kind: "line", item: `side_${side}`, from, to });
    from = to;
  }
  return curves;
}

export function polygonShape(input: PolygonAt<number>): PolygonShape | undefined {
  const { x, y, sides, radius, angle } = input;
  if (!Number.isInteger(sides) || sides < MIN_POLYGON_SIDES || sides > MAX_POLYGON_SIDES) return undefined;
  if (!Number.isFinite(radius) || radius <= 0) return undefined;
  const curves = closedSides([x, y], sides, radius, angle);
  return curves && profileIssue({ curves }) === undefined ? { ...input, curves } : undefined;
}

export function readPolygon(input: PolygonAt<string>, design: Design): PolygonShape | undefined {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const millimetres = (text: string) => evaluate(text, "length", parameters.values);
  const x = millimetres(input.x);
  const y = millimetres(input.y);
  const radius = millimetres(input.radius);
  const sides = evaluate(input.sides, "number", parameters.values);
  const angle = evaluate(input.angle, "angle", parameters.values);
  return x.ok && y.ok && radius.ok && sides.ok && angle.ok
    ? polygonShape({
        shape: input.shape,
        plane: input.plane,
        x: x.value,
        y: y.value,
        sides: sides.value,
        radius: radius.value,
        angle: angle.value,
      })
    : undefined;
}
