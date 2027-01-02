import type { Design, Step } from "./design";
import { evaluate, type FormulaProblem, type Values } from "./formula/evaluate";
import { parameterValues } from "./formula/parameters";
import { type Reference, sourcesOf } from "./references";
import type { StepTypes } from "./step-types";

/** Where a formula cannot be worked out. */
export type BadFormula = { readonly problem: FormulaProblem } & (
  | { readonly parameter: string }
  | { readonly step: string; readonly field: string }
);

function badStepFormula(step: Step, types: StepTypes, values: Values): BadFormula | undefined {
  for (const leaf of types.leaves(step)) {
    if (leaf.kind !== "formula") continue;
    const result = evaluate(leaf.text, leaf.of, values);
    if (!result.ok) return { step: step.id, field: leaf.field, problem: result.problem };
  }
  return undefined;
}

/** The first formula that cannot be worked out. A design never keeps one. */
export function badFormula({ parameters, steps }: Design, types: StepTypes): BadFormula | undefined {
  const worked = parameterValues(parameters);
  if (!worked.ok) return worked;
  for (const step of steps) {
    const bad = badStepFormula(step, types, worked.values);
    if (bad) return bad;
  }
  return undefined;
}

/**
 * Steps that point at something no earlier step makes, and the steps that need those. They stay in the design and fail until someone repairs them.
 * A step that is turned off makes nothing and needs nothing.
 */
export function brokenSteps(steps: readonly Step[], types: StepTypes): ReadonlySet<string> {
  const made = new Set<string>();
  const broken = new Set<string>();
  const missing = (reference: Reference) => sourcesOf(reference).some((source) => !made.has(source));
  for (const step of steps) {
    if (!step.enabled) continue;
    if (types.leaves(step).some((leaf) => leaf.kind === "reference" && missing(leaf.reference))) broken.add(step.id);
    else made.add(step.id);
  }
  return broken;
}

export function newlyBrokenSteps(before: readonly Step[], after: readonly Step[], types: StepTypes) {
  const already = brokenSteps(before, types);
  return [...brokenSteps(after, types)].filter((id) => !already.has(id));
}
