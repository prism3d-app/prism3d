import { placed } from "./change";
import type { Step } from "./design";
import { invalid, refuse } from "./refusal";
import type { StepTypes } from "./step-types";

/** The worker and the move dialog agree on which orders can be proposed. */
export function moveSteps(steps: readonly Step[], id: string, before: string | undefined, types: StepTypes) {
  const step = steps.find((one) => one.id === id);
  if (!step) return refuse({ code: "not-found", field: "step" });
  if (types.find(step)?.fixedFirst) return invalid("step");
  const next = placed(steps, step, before);
  return next.ok && types.misplacedSeed(next.value) ? invalid("before") : next;
}
