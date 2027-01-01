import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import { isGlobalProcess } from "../import/saved-plan";
import type { EditorPlateId, Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { emptyOverrides, type Plan, selectionKey } from "./editor-plan";
import type { BoundOverrides } from "./part-plan";
import { CONTROL_BYTES, type Overrides } from "./plate-input";

type Values = Overrides["process"];

export interface ProcessEdit {
  readonly plate: EditorPlateId;
  readonly target: { readonly selection: BrowserSelection; readonly settings: readonly Setting[] };
  readonly scope: "global" | "plate";
  readonly key: string;
  /** Reset is distinct from false, zero, or explicitly entering the inherited value. */
  readonly value: Values[string] | null;
}

// Check the field being edited, not profile resolution. The SDK still validates the complete recipe.
function accepts({ target, key, value }: ProcessEdit) {
  if (value === null) return true;
  const rule = target.settings.find((field) => field.scope === "process" && field.key === key);
  if (!rule) return false;
  switch (rule.type) {
    case "boolean":
      return typeof value === "boolean";
    case "choice":
      return typeof value === "string" && rule.choices.includes(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max;
    default: {
      const unexpected: never = rule;
      throw new Error(`Unexpected setting type: ${unexpected}`);
    }
  }
}

function explicit(values: Values, key: string) {
  return Object.hasOwn(values, key) ? values[key] : null;
}

function changed(values: Values, { key, value }: ProcessEdit): Values | undefined {
  if (explicit(values, key) === value) return;
  if (value !== null) return { ...values, [key]: value };
  const next = { ...values };
  delete next[key];
  return next;
}

function changeGlobal(state: EditorState, id: string, edit: ProcessEdit) {
  const process = changed(state.globalProcess[id] ?? {}, edit);
  if (!process) return;
  const globalProcess = { ...state.globalProcess };
  if (Object.keys(process).length) globalProcess[id] = process;
  else delete globalProcess[id];
  if (Object.keys(globalProcess).length && !isGlobalProcess(globalProcess)) return;

  // A different selection or a plate override shields the plate's actual SDK input.
  const affected = state.plates.filter(({ plan }) => {
    if (!plan?.selection || selectionKey(plan.selection) !== id) return false;
    return !Object.hasOwn(plan.settings.get(id)?.process ?? {}, edit.key);
  });
  return { after: { ...state, globalProcess }, affected: affected.map(({ id }) => id) };
}

function empty({ process, machine, filaments, local }: BoundOverrides) {
  return (
    !Object.keys(process).length &&
    !Object.keys(machine).length &&
    !local.length &&
    filaments.every((values) => !Object.keys(values).length)
  );
}

function changePlate(state: EditorState, plate: Plate, plan: Plan, id: string, edit: ProcessEdit) {
  const profile = plan.settings.get(id) ?? emptyOverrides(edit.target.selection);
  const process = changed(profile.process, edit);
  if (!process) return;
  const next = { ...profile, process };
  if (JSON.stringify(next).length > CONTROL_BYTES) return;
  const settings = new Map(plan.settings);
  if (empty(next)) settings.delete(id);
  else settings.set(id, next);
  const plates = state.plates.map((item) => (item === plate ? { ...plate, plan: { ...plan, settings } } : item));
  // Explicitly matching Global changes future inheritance, not the current SDK override map.
  const inherited = explicit(state.globalProcess[id] ?? {}, edit.key);
  const before = explicit(profile.process, edit.key) ?? inherited;
  const affected = before === (edit.value ?? inherited) ? [] : [plate.id];
  return { after: { ...state, plates }, affected };
}

export function stageProcessEdit(state: EditorState, edit: ProcessEdit) {
  const plate = state.plates.find(({ id }) => id === edit.plate);
  const plan = plate?.plan;
  if (!plate || !plan?.selection) return;
  const id = selectionKey(plan.selection);
  if (id !== selectionKey(edit.target.selection) || !accepts(edit)) return;
  return edit.scope === "global" ? changeGlobal(state, id, edit) : changePlate(state, plate, plan, id, edit);
}
