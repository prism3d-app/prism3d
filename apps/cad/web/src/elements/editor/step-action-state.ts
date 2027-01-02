import type { Step } from "../../design/design";
import type { OpenDesign } from "../../open/open-design";
import type { ActionDraft, StepConfirmation } from "./step-action-dialogs";
import { confirmedStepChange, type StepChange, stepImpact } from "./step-action-impact";
import { type MoveStep, moveChoices, moveCommand } from "./step-move";

export interface Target {
  readonly open: OpenDesign;
  readonly revision: number;
  readonly step: Step;
  readonly trigger: HTMLButtonElement;
}

type Named = ActionDraft & { readonly kind: "rename"; readonly name: string };
type Confirmation = StepConfirmation | (ActionDraft & MoveStep);

export type Edit = (Named | Confirmation) & { readonly target: Target };
export type Action = Edit | { readonly kind: "menu"; readonly target: Target };

export function startConfirmation(
  target: Target,
  kind: StepChange | "move",
): Confirmation & { readonly target: Target } {
  const { open, step } = target;
  const { steps } = open.shown.state.design;
  if (kind === "move") return { kind, target, destinations: moveChoices(steps, step) };
  return { kind, target, affected: stepImpact(kind, step, steps) };
}

export function confirmationCommand(action: Confirmation & { readonly target: Target }) {
  const { step } = action.target;
  return action.kind === "move"
    ? moveCommand(action, step.id)
    : confirmedStepChange(action.kind, step, action.affected.length > 0);
}
