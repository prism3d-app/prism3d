import { StepFailure } from "../build/failure";
import { type Design, MAX_STEPS, type Step } from "../design/design";
import { type Input, rewriteFormulas } from "../design/fields";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import type { FaceReference, Hint } from "../design/references";
import { readStepInput } from "../design/step-types";
import type { ArcCurve, FaceFrame } from "../engine/engine";
import type { LineCurve } from "../engine/profile";
import { type CircleAt, circleProfile, readCircle } from "./circle";
import { type ConstructionLine, readConstruction } from "./construction";
import { type LineAt, type LineShape, readLine } from "./line";
import { type LinkProfile, namedProfile, type SketchLink } from "./links";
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
import { linkStep, sketchSteps } from "./sketch-steps";
import { readSlot, type SlotAt, type SlotShape } from "./slot";
import { type LinkedInput, solveLinks } from "./solve-links";

interface FaceSupport {
  readonly face?: FaceReference;
  /** Only a sketch on a base plane can be moved or tilted. */
  readonly placement?: Placement<string>;
  readonly construction?: readonly ConstructionLine<string>[];
  /** Model edges to draw as guides. Only the model can say where they are. */
  readonly projections?: readonly Projection[];
  readonly links?: readonly SketchLink[];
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

function unlinked(input: SketchInput, design: Design): SketchShape | undefined {
  if (misplacedConstraint(input)) return undefined;
  const shape = resolvedSketch(input, design);
  const construction = readConstruction(input.construction, design);
  const where = whereOf(input, design);
  if (!shape || !construction || !where) return undefined;
  return { ...shape, ...where, ...(construction.length && { construction }) };
}

function outline(shape: SketchShape) {
  if (shape.shape === "circle") return circleProfile(shape);
  if (!("curves" in shape)) return rectangleProfile(shape);
  return { plane: shape.plane, curves: shape.curves, offset: 0 };
}

function sourceInput(step: Step) {
  if (!step.enabled) return undefined;
  const input = sketchInputOf(step);
  return input?.face || input?.placement ? undefined : input;
}

/** Collect only ancestors, then build each once in history order. A cycle or forward edge cannot resolve. */
export function sketchAncestors(ids: readonly string[], steps: readonly Step[]) {
  const needed = new Set(ids);
  const earlier = new Map<string, SketchInput>();
  for (const step of steps.toReversed()) {
    if (!needed.has(step.id)) continue;
    const input = sourceInput(step);
    if (earlier.has(step.id)) return undefined;
    if (!input) continue;
    earlier.set(step.id, input);
    input.links?.forEach(({ target }) => {
      needed.add(target.step);
    });
  }
  return [...earlier].reverse();
}

function evaluatedInput(input: SketchInput, values: Values) {
  let invalid = false;
  const numeric = rewriteFormulas(linkStep.fields, writeSketchInput(input), (text, of) => {
    const result = evaluate(text, of, values);
    if (result.ok) return result.value;
    invalid = true;
    return 0;
  });
  // Both the source steps and the draft have passed readStepInput before evaluation.
  return invalid ? undefined : (numeric as Input & LinkedInput);
}

function linkedShape(
  input: SketchInput,
  values: Values,
  profiles: ReadonlyMap<string, LinkProfile>,
): SketchShape | undefined {
  const numeric = evaluatedInput(input, values);
  if (!numeric) return undefined;
  const solved = solveLinks(numeric, (step) => profiles.get(step));
  return shapeOf(input, solved);
}

function shapeOf(input: SketchInput, solved: ReturnType<typeof solveLinks>): SketchShape | undefined {
  const {
    x,
    y,
    construction,
    sketch: { curves, open, plane },
  } = solved;
  const base = { x, y, plane, ...(construction.length && { construction }) };
  const first = curves[0];
  if (first?.kind === "circle") return { ...base, shape: "circle", diameter: first.radius * 2 };
  if (input.shape !== "line" && input.shape !== "path") return undefined;
  if (!curves.every((curve) => curve.kind === "line" || curve.kind === "arc")) return undefined;
  return { ...base, shape: input.shape, curves, ...(open && { open }) };
}

/** Resolve a set of base-plane outlines once in history order, including common ancestors. */
export function sketchProfiles(earlier: Iterable<readonly [string, SketchInput]>, design: Design, values: Values) {
  const profiles = new Map<string, LinkProfile>();
  for (const [id, source] of earlier) {
    try {
      const shape = source.links?.length ? linkedShape(source, values, profiles) : unlinked(source, design);
      const profile = shape && outline(shape);
      if (profile) profiles.set(id, namedProfile(source, profile));
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
    }
  }
  return profiles;
}

function previewLinks(input: SketchInput, design: Design, values: Values) {
  const earlier = sketchAncestors(input.links?.map(({ target }) => target.step) ?? [], design.steps);
  if (!earlier) return undefined;
  return linkedShape(input, values, sketchProfiles(earlier, design, values));
}

export function readSketch(input: SketchInput, design: Design): SketchShape | undefined {
  if (input.links === undefined) return unlinked(input, design);
  if (design.steps.length > MAX_STEPS || !readStepInput(linkStep, input).ok) return undefined;
  if (!input.links.length) return unlinked(input, design);
  const values = parameterValues(design.parameters);
  if (!values.ok) return undefined;
  try {
    return previewLinks(input, design, values.values);
  } catch (error) {
    if (error instanceof StepFailure) return undefined;
    throw error;
  }
}
