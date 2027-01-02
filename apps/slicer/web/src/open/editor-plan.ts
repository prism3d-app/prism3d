import type { BrowserSelection } from "@prism3d/shared/runtime";
import { belongsToOriginal } from "./part-membership";
import { type BoundOverrides, bindOverrides } from "./part-plan";
import { CONTROL_BYTES, type Overrides, type PlateEdits, validEdits } from "./plate-input";

/** Sparse project defaults by exact selection, never by display name or native key alone. */
export type GlobalProcess = Readonly<Record<string, Overrides["process"]>>;

export function sameValues(a: Overrides["process"] = {}, b: Overrides["process"] = {}) {
  return (
    a === b ||
    (Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && b[key] === value))
  );
}

export interface Plan {
  readonly selection: BrowserSelection | null;
  readonly edits: PlateEdits;
  readonly settings: ReadonlyMap<string, BoundOverrides>;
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

export function emptyOverrides({ distributionId, slots }: BrowserSelection): BoundOverrides {
  return { distributionId, machine: {}, process: {}, filaments: Array.from({ length: slots }, () => ({})), local: [] };
}

function usableSelection({ distributionId, key, slots }: BrowserSelection) {
  return distributionId && key && Number.isInteger(slots) && slots >= 1 && slots <= 256;
}

export function changePlan(
  command: PlanChange,
  plan: Plan,
  plate: number | null,
  plainBodies?: number,
): Plan | undefined {
  if (command.type === "select") {
    return usableSelection(command.selection) ? { ...plan, selection: { ...command.selection } } : undefined;
  }
  if (command.type === "edit") {
    const { edits } = command;
    if (!validEdits(edits) || JSON.stringify(edits).length > CONTROL_BYTES) return;
    return { ...plan, edits: structuredClone(edits) };
  }
  return configure(plan, command.selection, command.overrides, plate, plainBodies);
}

function configure(
  plan: Plan,
  selection: BrowserSelection,
  overrides: Overrides,
  plate: number | null,
  plainBodies?: number,
): Plan | undefined {
  const key = selectionKey(selection);
  if (!plan.selection || selectionKey(plan.selection) !== key) return;
  if (overrides.distributionId !== selection.distributionId || overrides.filaments.length !== selection.slots) return;
  if (JSON.stringify(overrides).length > CONTROL_BYTES) return;
  const bound = bindOverrides(overrides, plate, plainBodies);
  if (!bound) return;
  const settings = new Map(plan.settings);
  // The source projection cannot address additions or copies until they have been saved.
  const carried = settings.get(key)?.local.filter(({ ref }) => !belongsToOriginal(plate, ref)) ?? [];
  const { local, ...profile } = structuredClone(bound);
  settings.set(key, { ...profile, local: [...local, ...carried] });
  return { ...plan, settings };
}
