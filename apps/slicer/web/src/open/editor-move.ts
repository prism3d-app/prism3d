import type { EditorPlateId, Plate } from "./editor-document";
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
  const updated = { ...target, membership: moved.placed };
  const next = plates.map((plate) =>
    plate === source ? { ...source, membership: moved.remaining } : plate === target ? updated : plate,
  );
  if (isNew) next.push(updated);
  return { plates: next, confirmation: confirmation(source, target) };
}
