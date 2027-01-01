import type { EditorPlateId, Plate } from "./editor-document";
import type { PlateChange } from "./editor-history";
import { movePartPlans } from "./editor-part-plans";
import { newPlate } from "./editor-plates";
import { transferPartLock } from "./part-locks";
import { type PartRef, positioned, transferPart } from "./part-membership";
import { type PartPlacement, partKey } from "./part-placements";

export type MoveConfirmation = "into" | "out-of" | "between";

type StageTransfer = (to: EditorPlateId | null) =>
  | {
      readonly confirmation: MoveConfirmation | null;
      readonly target: Plate;
      apply(placements?: readonly PartPlacement[]): EditorPlateId | undefined;
    }
  | undefined;
export type StagePartMove = (
  to: EditorPlateId | null,
) => Pick<NonNullable<ReturnType<StageTransfer>>, "confirmation" | "apply"> | undefined;

/** A lock protects automatic placement, not manual edits. A manual transfer across a locked boundary needs confirmation. */
function confirmation(source: Plate, target: Plate): MoveConfirmation | null {
  if (source.locked) return target.locked ? "between" : "out-of";
  return target.locked ? "into" : null;
}

function transfer(source: Plate, target: Plate, part: PartRef) {
  const moved = transferPart(source, target, part);
  if (!moved) return;
  const locks = transferPartLock(source.lockedParts, target.lockedParts, part);
  const plans = movePartPlans(source.plan, target.plan, part);
  const remaining = { ...source, membership: moved.remaining, lockedParts: locks.remaining, plan: plans.source };
  const updated = { ...target, membership: moved.placed, lockedParts: locks.placed, plan: plans.destination };
  return { remaining, updated };
}

function transferAll(source: Plate, target: Plate, parts: readonly PartRef[]) {
  let result = { remaining: source, updated: target };
  for (const part of parts) {
    const moved = transfer(result.remaining, result.updated, part);
    if (!moved) return;
    result = moved;
  }
  return result;
}

type TransferContext = {
  readonly plates: readonly Plate[];
  readonly next: EditorPlateId;
  readonly current: () => boolean;
  commit(change: PlateChange, allocated: boolean): void;
};

function permitted(source: Plate, target: Plate, keys: ReadonlySet<string>, manual: boolean, allocated: boolean) {
  if (source === target || !keys.size) return false;
  if (manual) return !allocated || source.locked;
  return !source.locked && !target.locked && !source.lockedParts.some((part) => keys.has(partKey(part)));
}

/** Manual moves and confirmed overflow use the same occurrence, lock, and settings transfer. */
export function stageTransfer(
  context: TransferContext,
  from: EditorPlateId,
  parts: readonly PartRef[],
  manual: boolean,
): StageTransfer {
  const { plates, next, current } = context;
  const source = plates.find(({ id }) => id === from);
  const keys = new Set(parts.map(partKey));
  return (to) => {
    if (!source || !current()) return;
    const target = to === null ? newPlate(next, source.name) : plates.find(({ id }) => id === to);
    if (!target || !permitted(source, target, keys, manual, to === null)) return;
    const result = transferAll(source, target, parts);
    if (!result) return;
    return {
      target: result.updated,
      confirmation: confirmation(source, target),
      apply: (placements = []) => publishTransfer(context, result, keys, to === null, placements),
    };
  };
}

function publishTransfer(
  context: TransferContext,
  { remaining, updated }: NonNullable<ReturnType<typeof transferAll>>,
  moved: ReadonlySet<string>,
  allocated: boolean,
  placements: readonly PartPlacement[],
) {
  if (!context.current() || !placements.every(({ part }) => moved.has(partKey(part)))) return;
  const membership = placements.length ? positioned(updated, placements) : updated.membership;
  if (!membership) return;
  const target = { ...updated, membership };
  const before = context.plates;
  const after = before.map((plate) =>
    plate.id === remaining.id ? remaining : plate.id === target.id ? target : plate,
  );
  if (allocated) after.push(target);
  context.commit({ before, after, affected: [remaining.id, target.id] }, allocated);
  return target.id;
}
