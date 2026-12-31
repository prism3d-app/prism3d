import type { EditorPlateId, Plate } from "./editor-document";
import type { PlateChange } from "./editor-history";
import { editPartPlans, type PlanCopy } from "./editor-part-plans";
import { changePlan, emptyPlan, type PlanChange } from "./editor-plan";
import { changePartLocks } from "./part-locks";
import { emptyMembership, type PartMembership, type PartRef } from "./part-membership";

export const MAX_PLATE_NAME = 256;
export const validIndex = (index: number, max: number) => Number.isInteger(index) && index >= 0 && index <= max;
const validName = (name: string | null) => name === null || (name.length > 0 && name.length <= MAX_PLATE_NAME);

export function reorder(before: readonly Plate[], plate: Plate, from: number, to: number): PlateChange | undefined {
  if (from === to || !validIndex(to, before.length - 1)) return;
  const after = before.toSpliced(from, 1).toSpliced(to, 0, plate);
  // Order changes neither the moved plate nor its siblings' slice input.
  return { before, after, affected: [] };
}

export function updatePlate(
  command:
    | { readonly type: "rename-plate"; readonly name: string | null }
    | { readonly type: "set-plate-lock"; readonly locked: boolean }
    | PlanChange,
  plate: Plate,
  plainBodies?: number,
): Plate | undefined {
  if (command.type === "rename-plate") {
    const name = command.name === null ? null : command.name.trim();
    return validName(name) && name !== plate.name ? { ...plate, name } : undefined;
  }
  if (command.type === "set-plate-lock") {
    return command.locked === plate.locked ? undefined : { ...plate, locked: command.locked };
  }
  const plan = changePlan(command, plate.plan ?? emptyPlan, plate.sourceNumber, plainBodies);
  return plan && { ...plate, plan };
}

export function newPlate(id: EditorPlateId, name: string | null = null): Plate {
  return { id, sourceNumber: null, name, locked: false, lockedParts: [], plan: null, membership: emptyMembership };
}

export function updateMembership(
  plate: Plate,
  membership: PartMembership,
  removed: readonly PartRef[],
  copies: readonly PlanCopy[],
): Plate {
  return {
    ...plate,
    membership,
    lockedParts: changePartLocks(plate.lockedParts, removed, false),
    plan: editPartPlans(plate.plan, removed, copies),
  };
}

export function plateViews(
  plates: readonly Plate[],
  imported: readonly { readonly number: number; readonly items: number }[],
) {
  const counts = new Map(imported.map(({ number, items }) => [number, items]));
  return plates.map(({ id, name, locked, sourceNumber, membership }, index) => ({
    id,
    name,
    locked,
    number: index + 1,
    sourceNumber,
    items:
      (sourceNumber === null ? 0 : (counts.get(sourceNumber) ?? 0)) -
      membership.excluded.length +
      membership.added.length,
  }));
}
