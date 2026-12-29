import type { Design } from "../design/design";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { Plane, Profile } from "../engine/engine";

export type CircleAt<T> = {
  readonly shape: "circle";
  readonly plane: Plane;
  readonly x: T;
  readonly y: T;
  readonly diameter: T;
};

function circleFits({ x, y, diameter }: CircleAt<number>) {
  const radius = diameter / 2;
  return (
    radius > 0 &&
    [x, y].every(
      (value) =>
        [value - radius, value + radius].every(Number.isFinite) && value - radius < value && value + radius > value,
    )
  );
}

export function circleProfile(circle: CircleAt<number>): Profile | undefined {
  if (!circleFits(circle)) return undefined;
  const { plane, x, y, diameter } = circle;
  return { plane, offset: 0, curves: [{ kind: "circle", item: "rim", centre: [x, y], radius: diameter / 2 }] };
}

export function readCircle(input: CircleAt<string>, design: Design): CircleAt<number> | undefined {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const values = [input.x, input.y, input.diameter].map((text) => evaluate(text, "length", parameters.values));
  const [x, y, diameter] = values;
  if (!x?.ok || !y?.ok || !diameter?.ok) return undefined;
  const circle = { ...input, x: x.value, y: y.value, diameter: diameter.value };
  return circleFits(circle) ? circle : undefined;
}
