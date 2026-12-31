import { buildStep, type InputOf, type Site } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Input } from "../design/fields";
import {
  CONSTRUCTION_SKETCH_VERSION,
  constructionCurves,
  constructionField,
  invalidConstruction,
} from "./construction";
import { LINE_CONSTRAINT_VERSION } from "./line";
import { invalidLinks, LINK_VERSION, linkField, withItemNames } from "./links";
import { BEZIER_SKETCH_VERSION } from "./path";
import { currentProfile, invalidSketch, pathFields, pathSteps, size, type WithCurves } from "./path-steps";
import { PLANE_SKETCH_VERSION, placedFrame, placementField } from "./placement";
import { invalidPolygon, polygonShape } from "./polygon";
import { invalidProjections, PROJECTION_SKETCH_VERSION, projectionField, withProjections } from "./projection";
import {
  equalExtents,
  invalidAnchor,
  invalidEqualSides,
  misplacedRectangleConstraint,
  RECTANGLE_CONSTRAINT_VERSION,
  rectangleConstraintFields,
} from "./rectangle";
import { invalidRelations, RELATION_VERSION, relationFields } from "./relations";
import { type CornerRound, ROUND_SKETCH_VERSION, roundProfile } from "./round";
import { invalidRounds, roundsField } from "./round-input";
import { constrainedSegments, curveSegments } from "./segments";
import { invalidSlot, slotProfile } from "./slot";
import { solveLines } from "./solve-lines";
import { solveLinks } from "./solve-links";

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

const guidedFields = { ...placedFields, construction: constructionField } as const;
const invalidGuidedSketch = (input: Input) => invalidPlacedSketch(input) ?? invalidConstruction(input);

function buildGuidedSketch({ construction, ...input }: WithCurves<InputOf<typeof guidedFields>>, site: Site) {
  // A guide without a length is a mistake in the sketch, even though it would not change the outline.
  const guides = constructionCurves(construction);
  if (!guides) throw new StepFailure({ reason: "impossible", items: [] });
  const { sketch } = buildPlacedSketch(input, site);
  return { sketch: guides.length ? { ...sketch, construction: guides } : sketch };
}

/** The same sketches, with straight guides that are kept but never built into the outline. */
const constructionSketchStep = buildStep({
  type: "sketch",
  version: CONSTRUCTION_SKETCH_VERSION,
  fields: guidedFields,
  invalidField: invalidGuidedSketch,
  run: buildGuidedSketch,
});

const projectedFields = { ...guidedFields, projections: projectionField } as const;
const invalidProjectedSketch = (input: Input) => invalidGuidedSketch(input) ?? invalidProjections(input);

function buildProjectedSketch({ projections, ...input }: InputOf<typeof projectedFields>, site: Site) {
  const { sketch } = buildGuidedSketch(input, site);
  return withProjections(sketch, projections, site);
}

const projectionSketchStep = buildStep({
  type: "sketch",
  version: PROJECTION_SKETCH_VERSION,
  fields: projectedFields,
  invalidField: invalidProjectedSketch,
  run: buildProjectedSketch,
});

const constrainedFields = { ...projectedFields, ...rectangleConstraintFields } as const;

const constrainedSketchStep = buildStep({
  type: "sketch",
  version: RECTANGLE_CONSTRAINT_VERSION,
  fields: constrainedFields,
  invalidField: (input) => invalidProjectedSketch(input) ?? misplacedRectangleConstraint(input) ?? invalidAnchor(input),
  run: buildProjectedSketch,
});

const lineFields = { ...constrainedFields, segments: constrainedSegments } as const;
const lineStep = buildStep({
  ...constrainedSketchStep,
  version: LINE_CONSTRAINT_VERSION,
  fields: lineFields,
  run: buildProjectedSketch,
});

const relatedFields = { ...lineFields, ...relationFields } as const;
function buildRelated({ relations, equalSides, ...input }: InputOf<typeof relatedFields>, site: Site) {
  const segments = input.segments && solveLines(input.segments, relations);
  const extents = equalSides && equalExtents(input.width ?? 0, input.height ?? 0, equalSides);
  if ((input.segments && !segments) || (equalSides && !extents))
    throw new StepFailure({ reason: "impossible", items: [] });
  return buildProjectedSketch({ ...input, ...extents, segments }, site);
}

const relationStep = buildStep({
  ...lineStep,
  version: RELATION_VERSION,
  fields: relatedFields,
  invalidField: (input) => lineStep.invalidField?.(input) ?? invalidEqualSides(input) ?? invalidRelations(input),
  run: buildRelated,
});

export const linkedFields = { ...relatedFields, links: linkField } as const;
export const linkStep = buildStep({
  ...relationStep,
  version: LINK_VERSION,
  fields: linkedFields,
  invalidField: (input) => relationStep.invalidField?.(input) ?? invalidLinks(input),
  run(input, site) {
    if (!input.links?.length) return buildRelated(input, site);
    const { sketch, construction } = solveLinks(input, (step) => site.sketch({ kind: "step", step }));
    return withProjections(construction.length ? { ...sketch, construction } : sketch, input.projections, site);
  },
});

export const sketchSteps = [
  ...pathSteps,
  slotSketchStep,
  roundSketchStep,
  polygonSketchStep,
  bezierSketchStep,
  placedSketchStep,
  constructionSketchStep,
  projectionSketchStep,
  constrainedSketchStep,
  lineStep,
  relationStep,
  linkStep,
].map(withItemNames);
