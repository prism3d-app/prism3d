import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { EditorPlateId, Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { emptyPlan, type Plan, selectionKey } from "./editor-plan";
import { type ProcessProjection, replaceGlobal } from "./editor-process";
import { type BoundOverrides, sameAddress } from "./part-plan";
import { type Overrides, validEdits } from "./plate-input";

type Values = Overrides["process"];

export interface ProfileRequest {
  readonly selection: BrowserSelection;
  readonly mode: "keep" | "profile" | "restore";
  readonly global?: Values;
  readonly materials?: readonly number[];
}

export interface ProfileEdit extends ProfileRequest {
  readonly plate: EditorPlateId;
  /** Only a verified pair of native contexts permits carrying exceptions. */
  readonly carry: boolean;
}

function sameValues(a: Values, b: Values) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && b[key] === value)
  );
}

function usesProfile({ plan }: Plate, key: string) {
  return plan?.settings.has(key) || (plan?.selection && selectionKey(plan.selection) === key);
}

function sameExceptions(stored: BoundOverrides, carried: BoundOverrides) {
  return (
    sameValues(stored.process, carried.process) &&
    sameValues(stored.machine, carried.machine) &&
    stored.filaments.every((values, slot) => sameValues(values, carried.filaments[slot] ?? {})) &&
    stored.local.length === carried.local.length &&
    stored.local.every((local, index) => {
      const other = carried.local[index];
      return other && sameAddress(local, other) && sameValues(local.values, other.values);
    })
  );
}

function canAssign(plan: Plan, materials: readonly number[]) {
  const { edits } = plan;
  const retained = edits.materials.every((tool, slot) => materials[slot] === tool);
  if (plan.selection) return retained && materials.length === edits.materials.length;
  // An initial [0] is the single-slot placeholder. Otherwise even a first choice must retain assigned tools.
  return retained || (edits.materials.length === 1 && edits.materials[0] === 0);
}

function routed(plan: Plan, { selection, materials }: ProfileEdit) {
  const { edits } = plan;
  if (!materials) return edits.materials.length === selection.slots ? edits : undefined;
  if (!canAssign(plan, materials)) return;
  const next = { ...edits, materials };
  return validEdits(next) && materials.length === selection.slots ? next : undefined;
}

function switchedPlan(before: Plan, edit: ProfileEdit, source: string | null, key: string) {
  const edits = routed(before, edit);
  if (!edits) return "material";
  const plan = { ...before, selection: edit.selection, edits };
  const carry = edit.carry && source && source !== key && before.settings.get(source);
  if (!carry) return plan;
  const stored = before.settings.get(key);
  // Neither process choice authorizes replacing a different set of exceptions. Restore can still use it.
  if (stored) return sameExceptions(stored, carry) ? plan : "conflict";
  return { ...plan, settings: new Map(before.settings).set(key, carry) };
}

function desiredGlobal(state: EditorState, edit: ProfileEdit, source: string | null, stored: Values) {
  if (edit.mode === "profile") return edit.global ?? (source && !edit.carry ? stored : {});
  if (edit.mode === "keep" && source) return state.globalProcess[source] ?? {};
  return stored;
}

function switchedGlobal(state: EditorState, edit: ProfileEdit, source: string | null, key: string) {
  const stored = state.globalProcess[key] ?? {};
  const global = desiredGlobal(state, edit, source, stored);
  const unchanged = sameValues(stored, global);
  if (source === key && unchanged) return "unchanged";
  if (!unchanged && state.plates.some((other) => other.id !== edit.plate && usesProfile(other, key)))
    return "shared-global";
  const globalProcess = unchanged ? state.globalProcess : replaceGlobal(state, key, global);
  if (!globalProcess) return "settings";
  return { stored, global, globalProcess };
}

/** Inspection needs only the destination, never copies of inactive profiles. */
function destination(plan: Plan, key: string, global: Values): ProcessProjection {
  const profile = plan.settings.get(key);
  return {
    global,
    plate: profile?.process ?? {},
    plan: { ...plan, settings: new Map(profile ? [[key, profile]] : []) },
  };
}

export function stageProfileEdit(state: EditorState, edit: ProfileEdit) {
  const plate = state.plates.find(({ id }) => id === edit.plate);
  if (!plate) return "selection";
  const before = plate.plan ?? emptyPlan;
  const source = before.selection && selectionKey(before.selection);
  const key = selectionKey(edit.selection);
  const plan = switchedPlan(before, edit, source, key);
  if (typeof plan === "string") return plan;
  const values = switchedGlobal(state, edit, source, key);
  if (typeof values === "string") return values;
  const { stored, global, globalProcess } = values;
  const plates = state.plates.map((item) => (item === plate ? { ...plate, plan } : item));
  const projection = destination(plan, key, global);
  const explicit = projection.plate;
  const masked = source === key && sameValues({ ...stored, ...explicit }, { ...global, ...explicit });
  return { after: { ...state, plates, globalProcess }, affected: masked ? [] : [plate.id], projection };
}
