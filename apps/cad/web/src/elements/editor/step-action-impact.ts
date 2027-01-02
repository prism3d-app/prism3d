import { replace, without } from "../../design/change";
import { newlyBrokenSteps } from "../../design/checks";
import type { Step } from "../../design/design";
import { STEP_TYPES } from "../../step-types";

export type StepChange = "enabled" | "delete";

export function stepImpact(kind: StepChange, step: Step, steps: readonly Step[]) {
  if (kind === "enabled" && !step.enabled) return [];
  const after = kind === "delete" ? without(steps, step.id) : replace(steps, { ...step, enabled: false });
  const affected = new Set(newlyBrokenSteps(steps, after, STEP_TYPES));
  return steps.flatMap(({ id, name }, at) => (affected.has(id) ? { number: at + 1, name } : []));
}

export function confirmedStepChange(kind: StepChange, step: Step, hasAffectedSteps: boolean) {
  const permission = hasAffectedSteps ? { allowBroken: true } : {};
  return kind === "delete"
    ? { type: "step.remove", step: step.id, ...permission }
    : { type: "step.change", step: step.id, enabled: !step.enabled, ...permission };
}
