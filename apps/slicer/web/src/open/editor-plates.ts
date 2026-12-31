import type { EditorPlateId, Plate } from "./editor-document";
import { changePlan, emptyPlan, type PlanChange } from "./editor-plan";
import { emptyMembership } from "./part-membership";

export const MAX_PLATE_NAME = 256;
const validName = (name: string | null) => name === null || (name.length > 0 && name.length <= MAX_PLATE_NAME);
export function updatePlate(
  command:
    | { readonly type: "rename-plate"; readonly name: string | null }
    | { readonly type: "set-plate-lock"; readonly locked: boolean }
    | PlanChange,
  plate: Plate,
): Plate | undefined {
  if (command.type === "rename-plate") {
    const name = command.name === null ? null : command.name.trim();
    return validName(name) && name !== plate.name ? { ...plate, name } : undefined;
  }
  if (command.type === "set-plate-lock") {
    return command.locked === plate.locked ? undefined : { ...plate, locked: command.locked };
  }
  const plan = changePlan(command, plate.plan ?? emptyPlan);
  return plan && { ...plate, plan };
}

export function newPlate(id: EditorPlateId, name: string | null = null): Plate {
  return { id, sourceNumber: null, name, locked: false, lockedParts: [], plan: null, membership: emptyMembership };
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
