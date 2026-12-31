import type { BrowserSelection } from "@prism3d/shared/runtime";
import { CONTROL_BYTES, type Overrides, type PlateEdits, validEdits } from "./plate-input";

export interface Plan {
  readonly selection: BrowserSelection | null;
  readonly edits: PlateEdits;
  readonly settings: ReadonlyMap<string, Overrides>;
}

export const emptyPlan: Plan = {
  selection: null,
  edits: { materials: [0], layerHeights: [] },
  settings: new Map(),
};

export type PlanChange =
  | { readonly type: "select"; readonly selection: BrowserSelection }
  | { readonly type: "edit"; readonly edits: PlateEdits }
  | { readonly type: "configure"; readonly selection: BrowserSelection; readonly overrides: Overrides };

export function selectionKey({ distributionId, key, slots }: BrowserSelection) {
  return JSON.stringify([distributionId, key, slots]);
}

function usableSelection({ distributionId, key, slots }: BrowserSelection) {
  return distributionId && key && Number.isInteger(slots) && slots >= 1 && slots <= 256;
}

export function changePlan(command: PlanChange, plan: Plan): Plan | undefined {
  if (command.type === "select") {
    return usableSelection(command.selection) ? { ...plan, selection: { ...command.selection } } : undefined;
  }
  if (command.type === "edit") {
    const { edits } = command;
    if (!validEdits(edits) || JSON.stringify(edits).length > CONTROL_BYTES) return;
    return { ...plan, edits: structuredClone(edits) };
  }
  return configure(plan, command.selection, command.overrides);
}

function configure(plan: Plan, selection: BrowserSelection, overrides: Overrides): Plan | undefined {
  const key = selectionKey(selection);
  if (!plan.selection || selectionKey(plan.selection) !== key) return;
  if (overrides.distributionId !== selection.distributionId || overrides.filaments.length !== selection.slots) return;
  if (JSON.stringify(overrides).length > CONTROL_BYTES) return;
  const settings = new Map(plan.settings);
  settings.set(key, structuredClone(overrides));
  return { ...plan, settings };
}
