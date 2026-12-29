import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design, Step } from "../design/design";
import { type Fields, readInput } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type Reference, readReference } from "../design/references";
import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import { buildStep, type Site } from "./build-step";
import { type Failure, StepFailure } from "./failure";

export type ExtrudeInput = {
  readonly profile: Extract<Reference, { readonly kind: "step" }>;
  readonly distance: string;
};

export type CutInput = ExtrudeInput & { readonly target: Extract<Reference, { kind: "body" }> };

const fields = {
  profile: { kind: "reference", to: ["step"] },
  distance: { kind: "formula", of: "length" },
} as const;
const targetFields = { ...fields, target: { kind: "reference", to: ["body"], optional: true } } as const;

export function extrusionSolid(engine: Pick<Engine, "extrude">, step: string, profile: Profile, distance: number) {
  if (!(distance > 0)) throw new EngineFailure("impossible");
  return engine.extrude(step, profile, distance);
}

export const extrudeStep = buildStep({
  type: "extrude",
  version: 1,
  fields,
  run({ profile, distance }, site) {
    return added(site, extrusionSolid(site.engine, site.step, site.sketch(profile), distance));
  },
});

const added = (site: Site, body: Body) => ({ bodies: new Map(site.bodies).set(`${site.step}/1`, body) });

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

export const targetExtrusionStep = buildStep({
  type: extrudeStep.type,
  version: 2,
  fields: targetFields,
  run({ profile, distance, target }, site) {
    const body = extrusionSolid(site.engine, site.step, site.sketch(profile), distance);
    return target ? cut(site, target, body) : added(site, body);
  },
});

function readExtrusion(given: unknown, schema: Fields): ExtrudeInput | CutInput | undefined {
  const read = readInput(schema, given);
  if (!read.ok) return undefined;
  const profile = readReference(read.value["profile"]);
  const distance = read.value["distance"];
  if (profile?.kind !== "step" || typeof distance !== "string") return undefined;
  const target = readReference(read.value["target"]);
  return target?.kind === "body" ? { profile, distance, target } : { profile, distance };
}

export function readCutInput(given: unknown): CutInput | undefined {
  const input = readExtrusion(given, targetFields);
  return input && "target" in input ? input : undefined;
}

export function extrusionInputOf(step: Step): ExtrudeInput | CutInput | undefined {
  if (step.type !== extrudeStep.type) return undefined;
  if (step.version === extrudeStep.version) return readExtrusion(step.input, fields);
  if (step.version === targetExtrusionStep.version) return readExtrusion(step.input, targetFields);
  return undefined;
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
  const input = readExtrusion(given, fields);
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
