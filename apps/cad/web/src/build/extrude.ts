import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design, Step } from "../design/design";
import { readInput } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type Reference, readReference } from "../design/references";
import { type Engine, EngineFailure, type Profile } from "../engine/engine";
import { buildStep } from "./build-step";

export type ExtrudeInput = {
  readonly profile: Extract<Reference, { readonly kind: "step" }>;
  readonly distance: string;
};

const fields = {
  profile: { kind: "reference", to: ["step"] },
  distance: { kind: "formula", of: "length" },
} as const;

function solid(engine: Pick<Engine, "extrude">, step: string, profile: Profile, distance: number) {
  if (!(distance > 0)) throw new EngineFailure("impossible");
  return engine.extrude(step, profile, distance);
}

export const extrudeStep = buildStep({
  type: "extrude",
  version: 1,
  fields,
  run({ profile, distance }, site) {
    const body = solid(site.engine, site.step, site.sketch(profile), distance);
    return { bodies: new Map(site.bodies).set(`${site.step}/1`, body) };
  },
});

function readExtrudeInput(given: unknown): ExtrudeInput | undefined {
  const read = readInput(fields, given);
  if (!read.ok) return undefined;
  const profile = readReference(read.value["profile"]);
  const distance = read.value["distance"];
  return profile?.kind === "step" && typeof distance === "string" ? { profile, distance } : undefined;
}

export function extrudeInputOf(step: Step): ExtrudeInput | undefined {
  if (step.type !== extrudeStep.type || step.version !== extrudeStep.version) return undefined;
  return readExtrudeInput(step.input);
}

/** Independent of history and the committed scene, but stable for this design state. */
function previewStep({ steps }: Design) {
  const taken = new Set(steps.map(({ id }) => id));
  let id = "s_preview";
  for (let suffix = 1; taken.has(id); suffix += 1) id = `s_preview${suffix}`;
  return id;
}

function resolveExtrusion(sketches: ReadonlyMap<string, Profile>, design: Design, given: unknown) {
  const input = readExtrudeInput(given);
  const profile = input && sketches.get(input.profile.step);
  if (!input || !profile) return undefined;
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const distance = evaluate(input.distance, fields.distance.of, parameters.values);
  return distance.ok ? { profile, distance: distance.value } : undefined;
}

export function drawExtrusion(
  engine: Engine,
  sketches: ReadonlyMap<string, Profile>,
  design: Design,
  given: unknown,
  tolerance: number,
): ResultBody | undefined {
  const resolved = resolveExtrusion(sketches, design, given);
  if (!resolved) return undefined;
  const step = previewStep(design);
  try {
    const body = solid(engine, step, resolved.profile, resolved.distance);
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
