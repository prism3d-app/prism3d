import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design, Step } from "../design/design";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type Reference, readReference } from "../design/references";
import { readStepInput, type StepType } from "../design/step-types";
import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import { buildStep, type Site } from "./build-step";
import { type Failure, StepFailure } from "./failure";

export type ExtrudeInput = {
  readonly profile: Extract<Reference, { readonly kind: "step" }>;
  readonly distance: string;
};

export type CutInput = ExtrudeInput & {
  readonly target: Extract<Reference, { kind: "body" }>;
  readonly reverse?: boolean;
};

const fields = {
  profile: { kind: "reference", to: ["step"] },
  distance: { kind: "formula", of: "length" },
} as const;
const targetFields = { ...fields, target: { kind: "reference", to: ["body"], optional: true } } as const;
const directionFields = { ...targetFields, reverse: { kind: "flag", optional: true } } as const;

export function extrusionSolid(
  engine: Pick<Engine, "extrude">,
  step: string,
  profile: Profile,
  distance: number,
  reverse = false,
) {
  if (!(distance > 0)) throw new EngineFailure("impossible");
  return engine.extrude(step, profile, reverse ? -distance : distance);
}

export type CutRefusal = Extract<Failure, { reason: "cut" }>["outcome"];

/** Commit and preview accept exactly the same difference, irrespective of how either uses it. */
export function cutRemainder(
  engine: Pick<Engine, "volume">,
  original: Body,
  [result, ...other]: readonly Body[],
): Body | CutRefusal {
  if (!result) return "empty";
  if (other.length) return "split";
  const before = engine.volume(original);
  const removed = before - engine.volume(result);
  // Ignore roundoff in volume integration when the tool does not remove material.
  return removed > before * 1e-12 ? result : "no-material";
}

function cut(site: Site, target: CutInput["target"], tool: Body) {
  const original = site.body(target);
  const result = cutRemainder(site.engine, original, site.engine.combine("cut", original, tool));
  if (typeof result === "string") throw new StepFailure({ reason: "cut", outcome: result });
  return { bodies: new Map(site.bodies).set(target.body, result) };
}

function runExtrusion(
  site: Site,
  profile: ExtrudeInput["profile"],
  distance: number,
  target?: CutInput["target"],
  reverse?: boolean,
) {
  const body = extrusionSolid(site.engine, site.step, site.sketch(profile), distance, reverse);
  return target ? cut(site, target, body) : { bodies: new Map(site.bodies).set(`${site.step}/1`, body) };
}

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

export const extrusionSteps = [extrudeStep, targetExtrusionStep, directionalExtrusionStep] as const;

function readExtrusion(given: unknown, schema: StepType): ExtrudeInput | CutInput | undefined {
  const read = readStepInput(schema, given);
  if (!read.ok) return undefined;
  const profile = readReference(read.value["profile"]);
  const distance = read.value["distance"];
  if (profile?.kind !== "step" || typeof distance !== "string") return undefined;
  const target = readReference(read.value["target"]);
  if (target?.kind !== "body") return { profile, distance };
  const reverse = read.value["reverse"];
  return typeof reverse === "boolean" ? { profile, distance, target, reverse } : { profile, distance, target };
}

function extrusionType(version: number) {
  return extrusionSteps.find((type) => type.version === version);
}

export function readCutInput(given: unknown, version = directionalExtrusionStep.version): CutInput | undefined {
  const type = extrusionType(version);
  const input = type && readExtrusion(given, type);
  return input && "target" in input ? input : undefined;
}

export function extrusionInputOf(step: Step): ExtrudeInput | CutInput | undefined {
  if (step.type !== extrudeStep.type) return undefined;
  const type = extrusionType(step.version);
  return type && readExtrusion(step.input, type);
}

export function extrudeInputOf(step: Step): ExtrudeInput | undefined {
  const input = extrusionInputOf(step);
  return input && !("target" in input) ? input : undefined;
}

/** Independent of history and the committed scene, but stable for this design state. */
export function previewStep({ steps }: Design) {
  const taken = new Set(steps.map(({ id }) => id));
  let id = "s_preview";
  for (let suffix = 1; taken.has(id); suffix += 1) id = `s_preview${suffix}`;
  return id;
}

export function extrusionDistance(design: Design, input: ExtrudeInput) {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const distance = evaluate(input.distance, fields.distance.of, parameters.values);
  return distance.ok ? distance.value : undefined;
}

export function drawExtrusion(
  engine: Engine,
  sketches: ReadonlyMap<string, Profile>,
  design: Design,
  given: unknown,
  tolerance: number,
): ResultBody | undefined {
  const input = readExtrusion(given, extrudeStep);
  const profile = input && sketches.get(input.profile.step);
  if (!input || !profile) return undefined;
  const distance = extrusionDistance(design, input);
  if (distance === undefined) return undefined;
  const step = previewStep(design);
  try {
    const body = extrusionSolid(engine, step, profile, distance);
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
