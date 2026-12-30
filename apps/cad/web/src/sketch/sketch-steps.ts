import { buildStep, type InputOf, type Site } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Input } from "../design/fields";
import type { Profile } from "../engine/engine";
import {
  CONSTRUCTION_SKETCH_VERSION,
  constructionCurves,
  constructionField,
  invalidConstruction,
} from "./construction";
import { BEZIER_SKETCH_VERSION } from "./path";
import {
  connectedSketchStep,
  currentProfile,
  invalidSketch,
  originSketchStep,
  pathFields,
  pathSketchStep,
  size,
  sketchStep,
  type WithCurves,
} from "./path-steps";
import { PLANE_SKETCH_VERSION, placedFrame, placementField } from "./placement";
import { invalidPolygon, polygonShape } from "./polygon";
import { type CornerRound, ROUND_SKETCH_VERSION, roundedCurves } from "./round";
import { invalidRounds, roundsField } from "./round-input";
import { curveSegments } from "./segments";
import { invalidSlot, slotProfile } from "./slot";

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

function slotSketchProfile(input: WithCurves<InputOf<typeof slotFields>>) {
  const { shape, plane, x, y, spacing, width, angle } = input;
  if (shape !== "slot") return currentProfile({ ...input, shape });
  if (spacing !== undefined && width !== undefined && angle !== undefined)
    return slotProfile({ shape, plane, x, y, spacing, width, angle });
  return undefined;
}

function buildSlotSketch(
  input: WithCurves<InputOf<typeof slotFields>> & { readonly rounds?: readonly CornerRound<number>[] | undefined },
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

const roundFields = { ...slotFields, rounds: roundsField } as const;
const invalidRoundSketch = (input: Input) => invalidSlotSketch(input) ?? invalidRounds(input);
const roundSketchStep = buildStep({
  type: "sketch",
  version: ROUND_SKETCH_VERSION,
  fields: roundFields,
  invalidField: invalidRoundSketch,
  run: buildSlotSketch,
});

const polygonFields = {
  ...roundFields,
  shape: { kind: "choice", from: [...roundFields.shape.from, "polygon"] },
  sides: { kind: "formula", of: "number", optional: true },
  radius: size,
} as const;

function invalidPolygonSketch(input: Input) {
  if (input["shape"] === "polygon") return invalidPolygon(input);
  return ["sides", "radius"].find((key) => Object.hasOwn(input, key)) ?? invalidRoundSketch(input);
}

function buildPolygonSketch(input: WithCurves<InputOf<typeof polygonFields>>, site: Site) {
  const { shape, plane, x, y, sides, radius, angle, face } = input;
  if (shape !== "polygon") return buildSlotSketch({ ...input, shape }, site);
  const polygon =
    sides !== undefined &&
    radius !== undefined &&
    angle !== undefined &&
    polygonShape({ shape, plane, x, y, sides, radius, angle });
  if (!polygon) throw new StepFailure({ reason: "impossible", items: [] });
  const sketch = { plane, offset: 0, curves: polygon.curves };
  return { sketch: face ? { ...sketch, ...site.frame(face, plane) } : sketch };
}

const polygonSketchStep = buildStep({
  type: "sketch",
  version: 8,
  fields: polygonFields,
  invalidField: invalidPolygonSketch,
  run: buildPolygonSketch,
});

/** The same sketches, whose paths can also hold Bézier curves. */
const bezierFields = { ...polygonFields, segments: curveSegments } as const;
const bezierSketchStep = buildStep({
  ...polygonSketchStep,
  version: BEZIER_SKETCH_VERSION,
  fields: bezierFields,
  run: buildPolygonSketch,
});

/** A moved or tilted base plane cannot also be a face: a face already fixes where the sketch is. */
function invalidPlacedSketch(input: Input) {
  return input["placement"] !== undefined && input["face"] !== undefined ? "placement" : invalidPolygonSketch(input);
}

const placedFields = { ...bezierFields, placement: placementField } as const;

function buildPlacedSketch({ placement, ...input }: WithCurves<InputOf<typeof placedFields>>, site: Site) {
  const built = buildPolygonSketch(input, site);
  if (!placement) return built;
  const frame = placedFrame(input.plane, placement);
  if (!frame) throw new StepFailure({ reason: "impossible", items: [] });
  return { sketch: { ...built.sketch, frame } };
}

/** The same sketches, on a base plane that can be moved along its direction and turned about one of its axes. */
const placedSketchStep = buildStep({
  type: "sketch",
  version: PLANE_SKETCH_VERSION,
  fields: placedFields,
  invalidField: invalidPlacedSketch,
  run: buildPlacedSketch,
});

/** The same sketches, with straight guides that are kept but never built into the outline. */
const constructionSketchStep = buildStep({
  type: "sketch",
  version: CONSTRUCTION_SKETCH_VERSION,
  fields: { ...placedFields, construction: constructionField },
  invalidField: (input) => invalidPlacedSketch(input) ?? invalidConstruction(input),
  run({ construction, ...input }, site) {
    // A guide without a length is a mistake in the sketch, even though it would not change the outline.
    if (!constructionCurves(construction)) throw new StepFailure({ reason: "impossible", items: [] });
    return buildPlacedSketch(input, site);
  },
});

export const sketchSteps = [
  originSketchStep,
  sketchStep,
  connectedSketchStep,
  pathSketchStep,
  slotSketchStep,
  roundSketchStep,
  polygonSketchStep,
  bezierSketchStep,
  placedSketchStep,
  constructionSketchStep,
] as const;
