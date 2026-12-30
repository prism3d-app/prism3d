import { buildStep, type InputOf } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Input } from "../design/fields";
import type { Profile } from "../engine/engine";
import { circleProfile } from "./circle";
import { type LineShape, lineShape } from "./line";
import { type PathShape, pathShape } from "./path";
import { rectangleProfile } from "./rectangle";
import {
  closeField,
  type EvaluatedSegment,
  invalidSegments,
  lineSegments,
  pathSegments,
  resolvedLineSegment,
  resolvedPathSegment,
} from "./segments";

const planes = ["xy", "xz", "yz"] as const;
const length = { kind: "formula", of: "length" } as const;
export const size = { ...length, optional: true } as const;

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

const originSketchStep = buildStep({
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

export function invalidSketch(input: Input, taggedSegments = false) {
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

const connectedSketchStep = buildStep({
  type: "sketch",
  version: 4,
  fields: lineFields,
  invalidField: invalidSketch,
  run(input, site) {
    const sketch = input.shape === "line" ? buildLine(input) : sketchProfile({ ...input, shape: input.shape });
    return { sketch: input.face ? { ...sketch, ...site.frame(input.face, sketch.plane) } : sketch };
  },
});

export const pathFields = {
  ...lineFields,
  shape: { kind: "choice", from: ["rectangle", "circle", "line", "path"] },
  segments: pathSegments,
} as const;

/** Later versions add kinds of segment to the same fields. */
export type WithCurves<T> = Omit<T, "segments"> & { readonly segments?: readonly EvaluatedSegment[] | undefined };

export function currentProfile(input: WithCurves<InputOf<typeof pathFields>>): Profile {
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

export const pathSteps = [originSketchStep, sketchStep, connectedSketchStep, pathSketchStep];
