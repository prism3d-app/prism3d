import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design, Step } from "../design/design";
import { evaluate, type Values } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type Reference, readReference } from "../design/references";
import { readStepInput, type StepType } from "../design/step-types";
import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import { buildStep, type Site } from "./build-step";
import { cutRemainder, cutTool, extrusionSolid, type FixedExtent } from "./extrusion-solid";
import { extrudeEndFace } from "./face-end";
import { StepFailure } from "./failure";

export type ExtrudeInput = {
  readonly profile: Extract<Reference, { readonly kind: "step" }>;
  readonly distance: string;
  readonly oppositeDistance?: string;
};

export type CutInput = (ExtrudeInput | (Pick<ExtrudeInput, "profile"> & { readonly end: "through" })) & {
  readonly target: Extract<Reference, { kind: "body" }>;
  readonly reverse?: boolean;
};

const fields = {
  profile: { kind: "reference", to: ["step"] },
  distance: { kind: "formula", of: "length" },
} as const;
const targetFields = { ...fields, target: { kind: "reference", to: ["body"], optional: true } } as const;
const directionFields = { ...targetFields, reverse: { kind: "flag", optional: true } } as const;
const endFields = {
  ...directionFields,
  distance: { ...fields.distance, optional: true },
  end: { kind: "choice", from: ["through"], optional: true },
} as const;

function cut(site: Site, target: CutInput["target"], original: Body, tool: Body) {
  const result = cutRemainder(site.engine, original, site.engine.combine("cut", original, tool));
  if (typeof result === "string") throw new StepFailure({ reason: "cut", outcome: result });
  return { bodies: new Map(site.bodies).set(target.body, result) };
}

function makeExtrusion(
  site: Site,
  sketch: Profile,
  extent: FixedExtent | "through",
  target?: CutInput["target"],
  reverse?: boolean,
) {
  if (target) {
    const original = site.body(target);
    const tool = cutTool(site.engine, site.step, sketch, original, extent, reverse);
    if (typeof tool === "string") throw new StepFailure({ reason: "cut", outcome: tool });
    return cut(site, target, original, tool);
  }
  if (extent === "through") throw new EngineFailure("impossible");
  const body = extrusionSolid(site.engine, site.step, sketch, extent);
  return { bodies: new Map(site.bodies).set(`${site.step}/1`, body) };
}

const runExtrusion = (
  site: Site,
  profile: ExtrudeInput["profile"],
  extent: FixedExtent | "through",
  target?: CutInput["target"],
  reverse?: boolean,
) => makeExtrusion(site, site.sketch(profile), extent, target, reverse);

export const extrudeStep = buildStep({
  type: "extrude",
  version: 1,
  fields,
  run({ profile, distance }, site) {
    return runExtrusion(site, profile, distance);
  },
});

const targetExtrusionStep = buildStep({
  type: extrudeStep.type,
  version: 2,
  fields: targetFields,
  run({ profile, distance, target }, site) {
    return runExtrusion(site, profile, distance, target);
  },
});

const directionalExtrusionStep = buildStep({
  type: extrudeStep.type,
  version: 3,
  fields: directionFields,
  invalidField: ({ reverse, target }) => (reverse !== undefined && target === undefined ? "reverse" : undefined),
  run({ profile, distance, target, reverse }, site) {
    return runExtrusion(site, profile, distance, target, reverse);
  },
});

function invalidEnd({ end, distance, target, reverse }: Step["input"]) {
  if (end === "through") return target === undefined ? "target" : distance !== undefined ? "distance" : undefined;
  if (distance === undefined) return "distance";
  return reverse !== undefined && target === undefined ? "reverse" : undefined;
}

const endExtrusionStep = buildStep({
  type: extrudeStep.type,
  version: 4,
  fields: endFields,
  invalidField: invalidEnd,
  run({ profile, distance, end, target, reverse }, site) {
    return runExtrusion(site, profile, end ?? distance ?? 0, target, reverse);
  },
});

export const faceExtrusionStep = extrudeEndFace(makeExtrusion, invalidEnd);

function invalidTwoSided(input: Step["input"]) {
  if (input["oppositeDistance"] === undefined) return faceExtrusionStep.invalidField?.(input);
  return (
    (["end", "endFace", "reverse"] as const).find((field) => input[field] !== undefined) ??
    (input["distance"] === undefined ? "distance" : undefined)
  );
}

const twoSidedExtrusionStep = buildStep({
  type: extrudeStep.type,
  version: 6,
  fields: { ...faceExtrusionStep.fields, oppositeDistance: { ...fields.distance, optional: true } },
  invalidField: invalidTwoSided,
  run(input, site) {
    const { profile, distance, target, oppositeDistance } = input;
    if (oppositeDistance === undefined) return faceExtrusionStep.run(input, site);
    return runExtrusion(site, profile, { distance: distance ?? 0, oppositeDistance }, target);
  },
});

export const extrusionSteps = [
  extrudeStep,
  targetExtrusionStep,
  directionalExtrusionStep,
  endExtrusionStep,
  faceExtrusionStep,
  twoSidedExtrusionStep,
] as const;

export const throughCutVersion = endExtrusionStep.version;

function readFixed(profile: ExtrudeInput["profile"], { distance, oppositeDistance }: Step["input"]) {
  if (typeof distance !== "string") return undefined;
  return { profile, distance, ...(typeof oppositeDistance === "string" && { oppositeDistance }) };
}

function readExtrusion(given: unknown, schema: StepType): ExtrudeInput | CutInput | undefined {
  const read = readStepInput(schema, given);
  if (!read.ok) return undefined;
  const profile = readReference(read.value["profile"]);
  if (profile?.kind !== "step") return undefined;
  const target = readReference(read.value["target"]);
  if (target?.kind !== "body") return readFixed(profile, read.value);
  const reverse = read.value["reverse"];
  const direction = typeof reverse === "boolean" ? { reverse } : {};
  if (read.value["end"] === "through") return { profile, target, end: "through", ...direction };
  const fixed = readFixed(profile, read.value);
  return fixed && { ...fixed, target, ...direction };
}

function extrusionType(version: number) {
  return extrusionSteps.find((type) => type.version === version);
}

export function readCutInput(given: unknown, version = twoSidedExtrusionStep.version): CutInput | undefined {
  const type = extrusionType(version);
  const input = type && readExtrusion(given, type);
  return input && "target" in input ? input : undefined;
}

export function extrusionInputOf(step: Step): ExtrudeInput | CutInput | undefined {
  if (step.type !== extrudeStep.type) return undefined;
  const type = extrusionType(step.version);
  const input = type && readExtrusion(step.input, type);
  // The one-sided editor cannot reopen a two-sided step without losing its opposite distance.
  return input && !("oppositeDistance" in input) ? input : undefined;
}

function onlyNewBody(input: ExtrudeInput | CutInput | undefined) {
  return input && !("target" in input) ? input : undefined;
}

export function extrudeInputOf(step: Step): ExtrudeInput | undefined {
  return onlyNewBody(extrusionInputOf(step));
}

/** Independent of history and the committed scene, but stable for this design state. */
export function previewStep({ steps }: Design) {
  const taken = new Set(steps.map(({ id }) => id));
  let id = "s_preview";
  for (let suffix = 1; taken.has(id); suffix += 1) id = `s_preview${suffix}`;
  return id;
}

function length(formula: string, values: Values) {
  const distance = evaluate(formula, fields.distance.of, values);
  return distance.ok ? distance.value : undefined;
}

export function fixedExtent(design: Design, input: ExtrudeInput): FixedExtent | undefined {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const distance = length(input.distance, parameters.values);
  if (distance === undefined || input.oppositeDistance === undefined) return distance;
  const oppositeDistance = length(input.oppositeDistance, parameters.values);
  return oppositeDistance === undefined ? undefined : { distance, oppositeDistance };
}

export function extrusionDistance(design: Design, input: ExtrudeInput) {
  const extent = fixedExtent(design, input);
  return typeof extent === "number" ? extent : undefined;
}

export function drawExtrusion(
  engine: Engine,
  sketches: ReadonlyMap<string, Profile>,
  design: Design,
  given: unknown,
  tolerance: number,
): ResultBody | undefined {
  const input = onlyNewBody(readExtrusion(given, twoSidedExtrusionStep));
  const profile = input && sketches.get(input.profile.step);
  if (!input || !profile) return undefined;
  const extent = fixedExtent(design, input);
  if (extent === undefined) return undefined;
  const step = previewStep(design);
  try {
    const body = extrusionSolid(engine, step, profile, extent);
    try {
      return { id: `${step}/1`, mesh: engine.draw(body, tolerance).mesh };
    } finally {
      engine.release(body);
    }
  } catch (error) {
    if (!(error instanceof EngineFailure) || error.reason !== "impossible") throw error;
    return undefined;
  }
}
