import { isRecord } from "@prism3d/shared/cad/shape";
import { buildStep, type InputOf } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Design, Step } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { FaceReference } from "../design/references";
import { readStepInput } from "../design/step-types";
import type { Plane, Profile } from "../engine/engine";
import { type LineAt, type LineShape, lineShape, MAX_LINE_SEGMENTS, readLine } from "./line";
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
export type SketchInput = FaceSupport &
  ((RectangleInput & { readonly shape: "rectangle" }) | CircleAt<string> | LineAt<string>);
export type SketchShape = FaceSupport &
  ((NonNullable<ReturnType<typeof readRectangle>> & { readonly shape: "rectangle" }) | CircleAt<number> | LineShape);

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
    return { sketch: input.face ? { ...sketch, ...site.frame(input.face, sketch.plane) } : sketch };
  },
});

const item = { kind: "item" } as const;
const lineFields = {
  ...fields,
  face: { kind: "reference", to: ["face"], optional: true },
  shape: { kind: "choice", from: ["rectangle", "circle", "line"] },
  segments: {
    kind: "list",
    of: { kind: "group", fields: { id: item, length, angle: { kind: "formula", of: "angle" } } },
    min: 1,
    max: MAX_LINE_SEGMENTS,
    optional: true,
  },
  close: { ...item, optional: true },
} as const;

function invalidSketch(input: Input) {
  const { shape, segments, close } = input;
  if (shape !== "line") return ["segments", "close"].find((key) => Object.hasOwn(input, key)) ?? invalidSize(input);
  return ["width", "height", "diameter"].find((key) => Object.hasOwn(input, key)) ?? invalidSegments(segments, close);
}

function invalidSegments(segments: unknown, close: unknown) {
  if (!Array.isArray(segments)) return "segments";
  const ids = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    const id: unknown = isRecord(segment) ? segment["id"] : undefined;
    if (typeof id !== "string" || ids.has(id)) return `segments.${index}.id`;
    ids.add(id);
  }
  if (typeof close === "string" && ids.has(close)) return "close";
  return undefined;
}

function buildLine(input: InputOf<typeof lineFields>) {
  const { close, ...given } = input;
  const line = lineShape({ ...given, shape: "line", segments: input.segments ?? [], ...(close && { close }) });
  if (!line) throw new StepFailure({ reason: "impossible", items: [] });
  const { curves, open } = line;
  return { plane: line.plane, offset: 0, curves, ...(open && { open }) };
}

export const connectedSketchStep = buildStep({
  type: "sketch",
  version: 4,
  fields: lineFields,
  invalidField: invalidSketch,
  run(input, site) {
    const sketch = input.shape === "line" ? buildLine(input) : sketchProfile({ ...input, shape: input.shape });
    return { sketch: input.face ? { ...sketch, ...site.frame(input.face, sketch.plane) } : sketch };
  },
});

/** Recognize all saved sketch versions without changing their formulas. */
export function sketchInputOf(step: Step): SketchInput | undefined {
  if (step.type !== "sketch") return undefined;
  if (step.version === 1) {
    const input = rectangleInputOf(step);
    return input && { ...input, shape: "rectangle" };
  }
  const type = [originSketchStep, sketchStep, connectedSketchStep].find(({ version }) => version === step.version);
  if (!type) return undefined;
  const read = readStepInput(type, step.input);
  return read.ok ? (read.value as Input & SketchInput) : undefined;
}

export function writeSketchInput({ face, ...input }: SketchInput, step?: Step): Input {
  const { shape, ...unshaped } = input;
  const saved = step?.version === 1 ? unshaped : input;
  if (!face) return saved;
  const { near, place, ...named } = face;
  return { ...saved, face: { ...named, ...(near && { near }), ...(place && { place }) } };
}

function readCircle(input: CircleAt<string> & FaceSupport, design: Design): SketchShape | undefined {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const values = [input.x, input.y, input.diameter].map((text) => evaluate(text, length.of, parameters.values));
  const [x, y, diameter] = values;
  if (!x?.ok || !y?.ok || !diameter?.ok) return undefined;
  const circle = { ...input, x: x.value, y: y.value, diameter: diameter.value };
  return circleFits(circle) ? circle : undefined;
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  if (input.shape === "circle") return readCircle(input, design);
  if (input.shape === "line") {
    const line = readLine(input, design);
    return line && { ...line, ...(input.face && { face: input.face }) };
  }
  const rectangle = readRectangle(input, design);
  return rectangle && { ...input, ...rectangle };
}
