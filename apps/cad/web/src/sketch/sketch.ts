import { buildStep, type InputOf, type Site } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Design, Step } from "../design/design";
import type { Input } from "../design/fields";
import { parameterValues } from "../design/formula/parameters";
import type { FaceReference } from "../design/references";
import { readStepInput } from "../design/step-types";
import type { ArcCurve, Profile } from "../engine/engine";
import type { LineCurve } from "../engine/profile";
import { type CircleAt, circleProfile, readCircle } from "./circle";
import { type LineAt, type LineShape, lineShape, readLine } from "./line";
import { type PathAt, type PathShape, pathShape, readPath } from "./path";
import { type RectangleInput, readRectangle, rectangleInputOf, rectangleProfile } from "./rectangle";
import { type CornerRound, ROUND_SKETCH_VERSION, readRounds, roundedCurves } from "./round";
import { invalidRounds, roundsField } from "./round-input";
import {
  closeField,
  invalidSegments,
  lineSegments,
  pathSegments,
  resolvedLineSegment,
  resolvedPathSegment,
} from "./segments";
import { invalidSlot, readSlot, type SlotAt, type SlotShape, slotProfile } from "./slot";

interface FaceSupport {
  readonly face?: FaceReference;
}
type RectangleSketch = RectangleInput & {
  readonly shape: "rectangle";
  readonly rounds?: readonly CornerRound<string>[];
};
export type SketchInput = FaceSupport &
  (RectangleSketch | CircleAt<string> | LineAt<string> | PathAt<string> | SlotAt<string>);
type SharpRectangle = NonNullable<ReturnType<typeof readRectangle>> & { readonly shape: "rectangle" };
type RoundedRectangle = SharpRectangle & { readonly curves: readonly (LineCurve | ArcCurve)[] };
type ResolvedSketch = SharpRectangle | RoundedRectangle | CircleAt<number> | LineShape | PathShape | SlotShape;
export type SketchShape = FaceSupport & ResolvedSketch;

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

const lineFields = {
  ...fields,
  face: { kind: "reference", to: ["face"], optional: true },
  shape: { kind: "choice", from: ["rectangle", "circle", "line"] },
  segments: lineSegments,
  close: closeField,
} as const;

function invalidSketch(input: Input, taggedSegments = false) {
  const { shape, segments, close } = input;
  if (shape !== "line" && shape !== "path")
    return ["segments", "close"].find((key) => Object.hasOwn(input, key)) ?? invalidSize(input);
  return (
    ["width", "height", "diameter"].find((key) => Object.hasOwn(input, key)) ??
    invalidSegments(segments, close, taggedSegments ? shape : undefined)
  );
}

function chainProfile(chain: LineShape | PathShape | undefined): Profile {
  if (!chain) throw new StepFailure({ reason: "impossible", items: [] });
  const { plane, curves, open } = chain;
  return { plane, offset: 0, curves, ...(open && { open }) };
}

function buildLine({
  plane,
  x,
  y,
  segments,
  close,
}: Pick<InputOf<typeof lineFields>, "plane" | "x" | "y" | "segments" | "close">) {
  return chainProfile(lineShape({ shape: "line", plane, x, y, segments: segments ?? [], ...(close && { close }) }));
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

const pathFields = {
  ...lineFields,
  shape: { kind: "choice", from: ["rectangle", "circle", "line", "path"] },
  segments: pathSegments,
} as const;

function currentProfile(input: InputOf<typeof pathFields>): Profile {
  const { shape, segments, plane, x, y, close } = input;
  if (shape === "rectangle" || shape === "circle") return sketchProfile({ ...input, shape });
  if (shape === "line") {
    const lines = segments?.map(resolvedLineSegment);
    if (!lines?.every((line) => line !== undefined)) throw new StepFailure({ reason: "impossible", items: [] });
    return buildLine({ plane, x, y, segments: lines, close });
  }
  const path = segments?.map(resolvedPathSegment);
  return chainProfile(
    path?.every((segment) => segment !== undefined)
      ? pathShape({ shape, plane, x, y, segments: path, ...(close && { close }) })
      : undefined,
  );
}

const pathSketchStep = buildStep({
  type: "sketch",
  version: 5,
  fields: pathFields,
  invalidField: (input) => invalidSketch(input, true),
  run(input, site) {
    const sketch = currentProfile(input);
    return { sketch: input.face ? { ...sketch, ...site.frame(input.face, sketch.plane) } : sketch };
  },
});

const slotFields = {
  ...pathFields,
  shape: { kind: "choice", from: [...pathFields.shape.from, "slot"] },
  spacing: size,
  angle: { kind: "formula", of: "angle", optional: true },
} as const;

function invalidSlotSketch(input: Input) {
  if (input["shape"] === "slot") return invalidSlot(input);
  return ["spacing", "angle"].find((key) => Object.hasOwn(input, key)) ?? invalidSketch(input, true);
}

function slotSketchProfile(input: InputOf<typeof slotFields>) {
  const { shape, plane, x, y, spacing, width, angle } = input;
  if (shape !== "slot") return currentProfile({ ...input, shape });
  if (spacing !== undefined && width !== undefined && angle !== undefined)
    return slotProfile({ shape, plane, x, y, spacing, width, angle });
  return undefined;
}

function buildSlotSketch(
  input: InputOf<typeof slotFields> & { readonly rounds?: readonly CornerRound<number>[] | undefined },
  site: Site,
) {
  const { face, rounds } = input;
  const profile = slotSketchProfile(input);
  const sketch = profile && roundProfile(profile, rounds);
  if (!sketch) throw new StepFailure({ reason: "impossible", items: [] });
  return { sketch: face ? { ...sketch, ...site.frame(face, sketch.plane) } : sketch };
}

function roundProfile(profile: Profile, rounds: readonly CornerRound<number>[] | undefined) {
  if (!rounds?.length) return profile;
  if (!profile.curves.every((curve) => curve.kind !== "circle")) return undefined;
  const curves = roundedCurves(profile.curves, profile.open === true, rounds);
  return curves && { ...profile, curves };
}

const slotSketchStep = buildStep({
  type: "sketch",
  version: 6,
  fields: slotFields,
  invalidField: invalidSlotSketch,
  run: buildSlotSketch,
});

const roundSketchStep = buildStep({
  type: "sketch",
  version: ROUND_SKETCH_VERSION,
  fields: { ...slotFields, rounds: roundsField },
  invalidField: (input) => invalidSlotSketch(input) ?? invalidRounds(input),
  run: buildSlotSketch,
});

export const sketchSteps = [
  originSketchStep,
  sketchStep,
  connectedSketchStep,
  pathSketchStep,
  slotSketchStep,
  roundSketchStep,
] as const;

/** Recognize all saved sketch versions without changing their formulas. */
export function sketchInputOf(step: Step): SketchInput | undefined {
  if (step.type !== "sketch") return undefined;
  if (step.version === 1) {
    const input = rectangleInputOf(step);
    return input && { ...input, shape: "rectangle" };
  }
  const type = sketchSteps.find(({ version }) => version === step.version);
  if (!type) return undefined;
  const read = readStepInput(type, step.input);
  // The versioned fields and its invalidField check establish the shape's required fields.
  return read.ok ? (read.value as Input & SketchInput) : undefined;
}

export function writeSketchInput({ face, ...input }: SketchInput, step?: Step): Input {
  const { shape, ...unshaped } = input;
  const saved = step?.version === 1 ? unshaped : input;
  if (!face) return saved;
  const { near, place, ...named } = face;
  return { ...saved, face: { ...named, ...(near && { near }), ...(place && { place }) } };
}

function resolvedRectangle(input: RectangleSketch, design: Design): SharpRectangle | RoundedRectangle | undefined {
  const rectangle = readRectangle(input, design);
  if (!rectangle) return undefined;
  const shape: SharpRectangle = { ...rectangle, shape: "rectangle" };
  if (!input.rounds?.length) return shape;
  const profile = rectangleProfile(rectangle);
  const parameters = parameterValues(design.parameters);
  if (!profile || !parameters.ok) return undefined;
  const rounds = readRounds(input.rounds, parameters.values);
  const curves = rounds && roundedCurves(profile.curves, false, rounds);
  return curves && { ...shape, curves };
}

function resolvedSketch(input: SketchInput, design: Design): ResolvedSketch | undefined {
  switch (input.shape) {
    case "circle":
      return readCircle(input, design);
    case "slot":
      return readSlot(input, design);
    case "line":
      return readLine(input, design);
    case "path":
      return readPath(input, design);
    case "rectangle":
      return resolvedRectangle(input, design);
    default:
      return input satisfies never;
  }
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  const shape = resolvedSketch(input, design);
  return shape && (input.face ? { ...shape, face: input.face } : shape);
}
