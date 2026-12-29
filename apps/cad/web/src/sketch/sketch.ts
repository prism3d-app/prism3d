import { buildStep } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Design, Step } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { readStepInput } from "../design/step-types";
import type { Plane, Profile } from "../engine/engine";
import { type RectangleInput, readRectangle, rectangleInputOf, rectangleProfile } from "./rectangle";

type CircleAt<T> = {
  readonly shape: "circle";
  readonly plane: Plane;
  readonly x: T;
  readonly y: T;
  readonly diameter: T;
};
export type SketchInput = (RectangleInput & { readonly shape: "rectangle" }) | CircleAt<string>;
export type SketchShape =
  (NonNullable<ReturnType<typeof readRectangle>> & { readonly shape: "rectangle" }) | CircleAt<number>;

const planes = ["xy", "xz", "yz"] as const;
const length = { kind: "formula", of: "length" } as const;
const size = { ...length, optional: true } as const;

function invalidSize(input: Input) {
  const names =
    input["shape"] === "circle"
      ? { diameter: true, width: false, height: false }
      : {
          width: true,
          height: true,
          diameter: false,
        };
  return Object.entries(names).find(([key, required]) => Object.hasOwn(input, key) !== required)?.[0];
}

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

function circleProfile(circle: CircleAt<number>): Profile | undefined {
  if (!circleFits(circle)) return undefined;
  const { plane, x, y, diameter } = circle;
  return { plane, offset: 0, curves: [{ kind: "circle", item: "rim", centre: [x, y], radius: diameter / 2 }] };
}

export const sketchStep = buildStep({
  type: "sketch",
  version: 2,
  fields: {
    shape: { kind: "choice", from: ["rectangle", "circle"] },
    plane: { kind: "choice", from: planes },
    x: length,
    y: length,
    width: size,
    height: size,
    diameter: size,
  },
  invalidField: invalidSize,
  run({ shape, plane, x, y, width, height, diameter }) {
    const sketch =
      shape === "circle"
        ? circleProfile({ shape, plane, x, y, diameter: diameter ?? 0 })
        : rectangleProfile({ plane, x, y, width: width ?? 0, height: height ?? 0 });
    if (!sketch) throw new StepFailure({ reason: "impossible", items: [] });
    return { sketch };
  },
});

/** Known inputs were validated by the same rule as package reads and commands. */
export function sketchInputOf(step: Step): SketchInput | undefined {
  if (step.type !== "sketch") return undefined;
  if (step.version === 1) {
    const input = rectangleInputOf(step);
    return input && { ...input, shape: "rectangle" };
  }
  if (step.version !== sketchStep.version) return undefined;
  const input = readStepInput(sketchStep, step.input);
  return input.ok ? (input.value as SketchInput) : undefined;
}

export function writeSketchInput(input: SketchInput, step?: Step): Input {
  if (step?.version === 1) {
    const { shape, ...rectangle } = input;
    return rectangle;
  }
  return input;
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  if (input.shape === "rectangle") {
    const rectangle = readRectangle(input, design);
    return rectangle && { ...rectangle, shape: "rectangle" };
  }
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const values = [input.x, input.y, input.diameter].map((text) => evaluate(text, length.of, parameters.values));
  const [x, y, diameter] = values;
  if (!x?.ok || !y?.ok || !diameter?.ok) return undefined;
  const circle = { ...input, x: x.value, y: y.value, diameter: diameter.value };
  return circleFits(circle) ? circle : undefined;
}
