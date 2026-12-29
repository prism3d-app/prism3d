import { buildStep, type InputOf } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Design, Step } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type FaceReference, readReference } from "../design/references";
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
interface FaceSupport {
  readonly face?: FaceReference;
}
export type SketchInput = FaceSupport & ((RectangleInput & { readonly shape: "rectangle" }) | CircleAt<string>);
export type SketchShape = FaceSupport &
  ((NonNullable<ReturnType<typeof readRectangle>> & { readonly shape: "rectangle" }) | CircleAt<number>);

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

const fields = {
  shape: { kind: "choice", from: ["rectangle", "circle"] },
  plane: { kind: "choice", from: planes },
  x: length,
  y: length,
  width: size,
  height: size,
  diameter: size,
} as const;

function sketchProfile({ shape, plane, x, y, width, height, diameter }: InputOf<typeof fields>) {
  const sketch =
    shape === "circle"
      ? circleProfile({ shape, plane, x, y, diameter: diameter ?? 0 })
      : rectangleProfile({ plane, x, y, width: width ?? 0, height: height ?? 0 });
  if (!sketch) throw new StepFailure({ reason: "impossible", items: [] });
  return sketch;
}

export const originSketchStep = buildStep({
  type: "sketch",
  version: 2,
  fields,
  invalidField: invalidSize,
  run(input) {
    return { sketch: sketchProfile(input) };
  },
});

export const sketchStep = buildStep({
  ...originSketchStep,
  version: 3,
  fields: { ...fields, face: { kind: "reference", to: ["face"], optional: true } },
  run(input, site) {
    const sketch = sketchProfile(input);
    return { sketch: input.face ? { ...sketch, frame: site.frame(input.face, sketch.plane) } : sketch };
  },
});

/** Recognize all saved sketch versions without changing their formulas. */
export function sketchInputOf(step: Step): SketchInput | undefined {
  if (step.type !== "sketch") return undefined;
  if (step.version === 1) {
    const input = rectangleInputOf(step);
    return input && { ...input, shape: "rectangle" };
  }
  const type = [originSketchStep, sketchStep].find(({ version }) => version === step.version);
  if (!type) return undefined;
  const read = readStepInput(type, step.input);
  if (!read.ok) return undefined;
  const { shape, x, y, width, height, diameter, face } = read.value;
  const plane = planes.find((plane) => plane === read.value["plane"]);
  if (!plane || typeof x !== "string" || typeof y !== "string") return undefined;
  const reference = readReference(face);
  const support = reference?.kind === "face" ? { face: reference } : {};
  if (shape === "rectangle" && typeof width === "string" && typeof height === "string")
    return { ...support, shape, plane, x, y, width, height };
  return shape === "circle" && typeof diameter === "string" ? { ...support, shape, plane, x, y, diameter } : undefined;
}

export function writeSketchInput({ face, ...input }: SketchInput, step?: Step): Input {
  const { shape, ...unshaped } = input;
  const saved = step?.version === 1 ? unshaped : input;
  if (!face) return saved;
  const { near, place, ...named } = face;
  return { ...saved, face: { ...named, ...(near && { near }), ...(place && { place }) } };
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  if (input.shape === "rectangle") {
    const rectangle = readRectangle(input, design);
    return rectangle && { ...rectangle, shape: "rectangle", ...(input.face && { face: input.face }) };
  }
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const values = [input.x, input.y, input.diameter].map((text) => evaluate(text, length.of, parameters.values));
  const [x, y, diameter] = values;
  if (!x?.ok || !y?.ok || !diameter?.ok) return undefined;
  const circle = { ...input, x: x.value, y: y.value, diameter: diameter.value };
  return circleFits(circle) ? circle : undefined;
}
