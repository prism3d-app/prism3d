import type { Design, Step } from "../design/design";
import type { Input } from "../design/fields";
import { parameterValues } from "../design/formula/parameters";
import type { FaceReference, Hint } from "../design/references";
import { readStepInput } from "../design/step-types";
import type { ArcCurve, FaceFrame } from "../engine/engine";
import type { LineCurve } from "../engine/profile";
import { type CircleAt, readCircle } from "./circle";
import { type ConstructionLine, readConstruction } from "./construction";
import { type LineAt, type LineShape, readLine } from "./line";
import { type PathAt, type PathShape, readPath } from "./path";
import { type Placement, placedFrame, readPlacement } from "./placement";
import { type PolygonAt, type PolygonShape, readPolygon } from "./polygon";
import type { Projection } from "./projection";
import {
  misplacedRectangleConstraint,
  type RectangleInput,
  readRectangle,
  rectangleInputOf,
  rectangleProfile,
} from "./rectangle";
import { type CornerRound, readRounds, roundedCurves } from "./round";
import { sketchSteps } from "./sketch-steps";
import { readSlot, type SlotAt, type SlotShape } from "./slot";

interface FaceSupport {
  readonly face?: FaceReference;
  /** Only a sketch on a base plane can be moved or tilted. */
  readonly placement?: Placement<string>;
  readonly construction?: readonly ConstructionLine<string>[];
  /** Model edges to draw as guides. Only the model can say where they are. */
  readonly projections?: readonly Projection[];
}
interface Placed {
  readonly face?: FaceReference;
  /** The axes of a moved or tilted base plane, or of a face, which comes from the built model with its body. */
  readonly frame?: (FaceFrame & { readonly support?: string }) | undefined;
  /** Guides to draw with the sketch. They are not in its outline. */
  readonly construction?: readonly LineCurve[];
}
type RectangleSketch = RectangleInput & {
  readonly shape: "rectangle";
  readonly rounds?: readonly CornerRound<string>[];
};
export type SketchInput = FaceSupport &
  (RectangleSketch | CircleAt<string> | LineAt<string> | PathAt<string> | SlotAt<string> | PolygonAt<string>);
type SharpRectangle = NonNullable<ReturnType<typeof readRectangle>> & { readonly shape: "rectangle" };
type RoundedRectangle = SharpRectangle & { readonly curves: readonly (LineCurve | ArcCurve)[] };
type ResolvedSketch =
  SharpRectangle | RoundedRectangle | CircleAt<number> | LineShape | PathShape | SlotShape | PolygonShape;
export type SketchShape = Placed & ResolvedSketch;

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

/** A reference is saved without the hints it does not have. */
const written = <R extends Hint>({ near, place, ...named }: R) => ({
  ...named,
  ...(near && { near }),
  ...(place && { place }),
});

export function writeSketchInput({ face, projections, ...input }: SketchInput, step?: Step): Input {
  const { shape, ...unshaped } = input;
  return {
    ...(step?.version === 1 ? unshaped : input),
    ...(face && { face: written(face) }),
    ...(projections && { projections: projections.map(({ id, edge }) => ({ id, edge: written(edge) })) }),
  };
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
    case "polygon":
      return readPolygon(input, design);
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

/** The face or the moved plane a sketch is on, nothing for a base plane, or undefined when it cannot be worked out. */
function whereOf({ face, placement, plane }: SketchInput, design: Design): Placed | undefined {
  if (!placement) return face ? { face } : {};
  const read = readPlacement(placement, design);
  const frame = read && placedFrame(plane, read);
  return frame && { frame };
}

function misplacedConstraint(input: SketchInput) {
  if ("relations" in input && input.shape !== "line" && input.shape !== "path") return "relations";
  return misplacedRectangleConstraint(input);
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  if (misplacedConstraint(input)) return undefined;
  const shape = resolvedSketch(input, design);
  const construction = readConstruction(input.construction, design);
  const where = whereOf(input, design);
  if (!shape || !construction || !where) return undefined;
  return { ...shape, ...where, ...(construction.length && { construction }) };
}
