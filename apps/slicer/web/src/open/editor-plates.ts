import type { DraftPart } from "./draft-parts";
import type { EditorPlateId } from "./editor-document";
import type { PlateChange } from "./editor-history";
import { editPartPlans, type PlanCopy } from "./editor-part-plans";
import { changePlan, emptyPlan, type Plan, type PlanChange } from "./editor-plan";
import { type PartFilament, withFilament } from "./part-filaments";
import { changePartLocks } from "./part-locks";
import { emptyMembership, type PartMembership, type PartRef } from "./part-membership";
import type { Overrides } from "./plate-input";

export interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly name: string | null;
  readonly locked: boolean;
  readonly lockedParts: readonly PartRef[];
  readonly filaments?: readonly PartFilament[];
  readonly draftProcess?: Overrides["process"];
  readonly draftParts?: readonly DraftPart[];
  readonly plan: Plan | null;
  readonly membership: PartMembership;
}

export type PlateCommand =
  | { readonly type: "assign-filament"; readonly plate: EditorPlateId; readonly ref: PartRef; readonly slot: number }
  | { readonly type: "insert-plate"; readonly index: number }
  | { readonly type: "remove-plate"; readonly plate: EditorPlateId }
  | { readonly type: "reorder-plate"; readonly plate: EditorPlateId; readonly index: number }
  | { readonly type: "rename-plate"; readonly plate: EditorPlateId; readonly name: string | null }
  | { readonly type: "set-plate-lock"; readonly plate: EditorPlateId; readonly locked: boolean }
  | (PlanChange & { readonly plate: EditorPlateId });

export const MAX_PLATE_NAME = 256;
const validIndex = (index: number, max: number) => Number.isInteger(index) && index >= 0 && index <= max;
const validName = (name: string | null) => name === null || (name.length > 0 && name.length <= MAX_PLATE_NAME);

function reorder(before: readonly Plate[], plate: Plate, from: number, to: number): PlateChange | undefined {
  if (from === to || !validIndex(to, before.length - 1)) return;
  const after = before.toSpliced(from, 1).toSpliced(to, 0, plate);
  // Order changes neither the moved plate nor its siblings' slice input.
  return { after, affected: [] };
}

function insert(before: readonly Plate[], next: EditorPlateId, index: number): PlateChange | undefined {
  if (!validIndex(index, before.length)) return;
  return { after: before.toSpliced(index, 0, newPlate(next)), affected: [next] };
}

function remove(before: readonly Plate[], plate: Plate, index: number): PlateChange | undefined {
  if (before.length === 1) return;
  return { after: before.toSpliced(index, 1), affected: [plate.id] };
}

function updatePlate(
  command: Exclude<PlateCommand, { type: "insert-plate" | "remove-plate" | "reorder-plate" | "assign-filament" }>,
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

export function stagePlateCommand(
  command: PlateCommand,
  before: readonly Plate[],
  next: EditorPlateId,
  plainBodies: number | undefined,
): PlateChange | undefined {
  if (command.type === "insert-plate") return insert(before, next, command.index);
  const index = before.findIndex(({ id }) => id === command.plate);
  const plate = before[index];
  if (!plate) return;
  if (command.type === "reorder-plate") return reorder(before, plate, index, command.index);
  if (command.type === "remove-plate") return remove(before, plate, index);
  if (command.type === "assign-filament") return assign(before, plate, index, command);
  const updated = updatePlate(command, plate, plainBodies);
  if (!updated) return;
  return { after: before.with(index, updated), affected: plate.plan === updated.plan ? [] : [plate.id] };
}

function assign(
  before: readonly Plate[],
  plate: Plate,
  index: number,
  { ref, slot }: Extract<PlateCommand, { type: "assign-filament" }>,
) {
  const plan = plate.plan;
  if (!plan?.selection || slot >= plan.selection.slots || plan.edits.unassigned?.includes(slot)) return;
  const updated = withFilament(plate, ref, slot);
  return updated && { after: before.with(index, updated), affected: [plate.id] };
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
    ...editPartPlans(plate, removed, copies),
    membership,
    lockedParts: changePartLocks(plate.lockedParts, removed, false),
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
