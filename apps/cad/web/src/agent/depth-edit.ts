import { isRecord } from "@prism3d/shared/cad/shape";
import { extrudeInputOf, extrusionDistance } from "../build/extrude";
import type { Design, Step } from "../design/design";
import { evaluate } from "../design/formula/evaluate";
import { stepsNamedBy } from "../design/references";
import { STEP_TYPES } from "../step-types";

const depthInput = (step: Step) =>
  step.enabled && exact(step.input, ["profile", "distance"]) ? extrudeInputOf(step) : undefined;

function namedSteps(step: Step) {
  return STEP_TYPES.leaves(step).flatMap((leaf) => (leaf.kind === "reference" ? stepsNamedBy(leaf.reference) : []));
}

/** This first turn can check an independent prism without trial-building dependent history. */
export function depthOptions({ steps }: Design) {
  const referenced = new Set(steps.flatMap(namedSteps));
  return steps.flatMap((step, index) => (!referenced.has(step.id) && depthInput(step) ? [{ step, index }] : []));
}

export function depthTarget(design: Design, id: string) {
  const step = depthOptions(design).find(({ step }) => step.id === id)?.step;
  const input = step && depthInput(step);
  const depth = input && extrusionDistance(design, input);
  if (!step || !input || depth === undefined || depth <= 0) return undefined;
  return { step, input, depth };
}

type Target = NonNullable<ReturnType<typeof depthTarget>>;

export function turnText(message: string, { step, input, depth }: Target, units: Design["units"]) {
  const context = { step: step.id, name: step.name, profile: input.profile, depthMm: depth, units };
  return [
    "Suggest only one depth edit to the selected one-sided New body Extrude. If the request is not for that edit, answer without a tool.",
    `Use cad_command with ${JSON.stringify(command(step.id, { ...input, distance: "<positive length with units>" }))}. Keep the step and profile unchanged.`,
    `Selected Extrude: ${JSON.stringify(context)}`,
    `User message: ${message}`,
  ].join("\n");
}

const command = (step: string, input: Target["input"]) => ({ type: "step.change", step, input });
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const sameProfile = (given: unknown, id: string) =>
  isRecord(given) && exact(given, ["kind", "step"]) && given["kind"] === "step" && given["step"] === id;

function proposedDistance(target: Target, given: unknown) {
  if (!isRecord(given) || !exact(given, ["profile", "distance"])) return undefined;
  const { profile, distance } = given;
  return sameProfile(profile, target.input.profile.step) && typeof distance === "string" ? distance : undefined;
}

function commandInput(given: unknown, step: string) {
  if (!isRecord(given) || !exact(given, ["type", "step", "input"])) return undefined;
  return given["type"] === "step.change" && given["step"] === step ? given["input"] : undefined;
}

/** An untrusted proposal can name only the selected step, and can change only its depth. */
export function depthEdit(target: Target, args: unknown) {
  const { step, input, depth } = target;
  const distance = proposedDistance(target, commandInput(args, step.id));
  if (distance === undefined) return undefined;
  const result = evaluate(distance, "length", new Map());
  if (!result.ok || result.value <= 0 || result.value === depth) return undefined;
  return command(step.id, { ...input, distance });
}
