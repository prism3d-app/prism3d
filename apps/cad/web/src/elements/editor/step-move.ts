import type { Step } from "../../design/design";
import { moveSteps } from "../../design/step-order";
import { STEP_TYPES } from "../../step-types";
import { affectedSteps } from "./step-action-impact";

const end = "end";
export interface Destination {
  readonly key: string;
  readonly before: string | undefined;
  readonly title: string;
  readonly action: string;
}

interface Selection {
  readonly destination: Destination;
  readonly affected: ReturnType<typeof affectedSteps>;
}

export interface MoveStep {
  readonly kind: "move";
  readonly destinations: readonly Destination[];
  readonly selection?: Selection | undefined;
}

export function canMoveStep(steps: readonly Step[], step: Step) {
  const first = steps[0];
  const movable = steps.length - (first && STEP_TYPES.find(first)?.fixedFirst ? 1 : 0);
  return movable > 1 && !STEP_TYPES.find(step)?.fixedFirst;
}

export function moveChoices(steps: readonly Step[], step: Step): readonly Destination[] {
  if (STEP_TYPES.find(step)?.fixedFirst) return [];
  const at = steps.findIndex(({ id }) => id === step.id);
  if (at < 0) return [];
  const others = steps.filter(({ id }) => id !== step.id);
  const first = others[0] && STEP_TYPES.find(others[0])?.fixedFirst ? 1 : 0;
  return Array.from({ length: others.length + 1 - first }, (_, index) => first + index).flatMap((index) => {
    if (index === at) return [];
    const before = others[index]?.id;
    const previous = others[index - 1];
    const key = before ?? end;
    const number = String(index + (index > at ? 1 : 0)).padStart(2, "0");
    return previous
      ? { key, before, title: `After ${previous.name} (step ${number})`, action: `Move after ${previous.name}` }
      : { key, before, title: "At the beginning", action: "Move to beginning" };
  });
}

export function chooseMove(move: MoveStep, key: string, step: Step, steps: readonly Step[]): Selection | undefined {
  const destination = move.destinations.find((option) => option.key === key);
  if (!destination) return undefined;
  const proposal = moveSteps(steps, step.id, destination.before, STEP_TYPES);
  return proposal.ok ? { destination, affected: affectedSteps(steps, proposal.value) } : undefined;
}

export function moveCommand(move: MoveStep, step: string) {
  const selection = move.selection;
  if (!selection || selection.affected.length) return undefined;
  const { before } = selection.destination;
  return { type: "step.move", step, ...(before !== undefined && { before }) };
}
