import type { EditorPlateId, Plate } from "./editor-document";
import { movePartPlans } from "./editor-part-plans";
import { transferPartLock } from "./part-locks";
import { type PartRef, transferPart } from "./part-membership";

export type MoveConfirmation = "into" | "out-of" | "between";

export type StagePartMove = (
  to: EditorPlateId | null,
) => { readonly confirmation: MoveConfirmation | null; apply(): EditorPlateId | undefined } | undefined;

/** A lock protects automatic placement, not manual edits. A manual transfer across a locked boundary needs confirmation. */
function confirmation(source: Plate, target: Plate): MoveConfirmation | null {
  if (source.locked) return target.locked ? "between" : "out-of";
  return target.locked ? "into" : null;
}

export function stagePartMove(plates: readonly Plate[], source: Plate, target: Plate, part: PartRef) {
  if (target === source) return;
  const isNew = !plates.includes(target);
  if (isNew && !source.locked) return;
  const moved = transferPart(source, target, part);
  if (!moved) return;
  const locks = transferPartLock(source.lockedParts, target.lockedParts, part);
  const plans = movePartPlans(source.plan, target.plan, part);
  const remaining = { ...source, membership: moved.remaining, lockedParts: locks.remaining, plan: plans.source };
  const updated = { ...target, membership: moved.placed, lockedParts: locks.placed, plan: plans.destination };
  const next = plates.map((plate) => (plate === source ? remaining : plate === target ? updated : plate));
  if (isNew) next.push(updated);
  return { plates: next, confirmation: confirmation(source, target) };
}
