import { buildStep, type InputOf, type Site } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Input } from "../design/fields";
import type { Profile } from "../engine/engine";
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
const bezierSketchStep = buildStep({
  ...polygonSketchStep,
  version: BEZIER_SKETCH_VERSION,
  fields: { ...polygonFields, segments: curveSegments },
  run: buildPolygonSketch,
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
] as const;
