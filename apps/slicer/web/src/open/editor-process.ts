import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import { isGlobalProcess } from "../import/saved-plan";
import { accepts } from "../settings/intent";
import type { EditorPlateId, Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { emptyOverrides, type Plan, selectionKey } from "./editor-plan";
import { type BoundOverrides, type ProcessPart, sameAddress } from "./part-plan";
import { CONTROL_BYTES, type Overrides } from "./plate-input";

type Values = Overrides["process"];

/** A null plate inspects Global alone, without any plate or local overrides. */
export interface ProcessProjection {
  readonly global: Values;
  readonly plate: Values | null;
  readonly local?: BoundOverrides["local"];
  /** Profile switches inspect the proposed plan, never a temporary selection in history. */
  readonly plan?: Plan;
}

export type ProcessScope =
  { readonly scope: "global" | "plate" } | { readonly scope: "part"; readonly part: ProcessPart };

export type ProcessEdit = ProcessScope & {
  readonly plate: EditorPlateId;
  readonly target: { readonly selection: BrowserSelection; readonly settings: readonly Setting[] };
  readonly key: string;
  /** Reset is distinct from false, zero, or explicitly entering the inherited value. */
  readonly value: Values[string] | null;
};

// Check the field being edited, not profile resolution. The SDK still validates the complete recipe.
function validEdit({ target, key, value }: ProcessEdit) {
  if (value === null) return true;
  const rule = target.settings.find((field) => field.scope === "process" && field.key === key);
  return !!rule && accepts(rule, value);
}

function explicit(values: Values, key: string) {
  return Object.hasOwn(values, key) ? values[key] : null;
}

export function changedValues(values: Values, { key, value }: Pick<ProcessEdit, "key" | "value">): Values | undefined {
  if (explicit(values, key) === value) return;
  if (value !== null) return { ...values, [key]: value };
  const next = { ...values };
  delete next[key];
  return next;
}

export function replaceGlobal(state: EditorState, id: string, process: Values) {
  const globalProcess = { ...state.globalProcess };
  if (Object.keys(process).length) globalProcess[id] = process;
  else delete globalProcess[id];
  if (Object.keys(globalProcess).length && !isGlobalProcess(globalProcess)) return;
  return globalProcess;
}

function changeGlobal(state: EditorState, id: string, edit: ProcessEdit) {
  const process = changedValues(state.globalProcess[id] ?? {}, edit);
  if (!process) return;
  const globalProcess = replaceGlobal(state, id, process);
  if (!globalProcess) return;

  // A different selection or a plate override shields the plate's actual SDK input.
  const affected = state.plates.filter(({ plan }) => {
    if (!plan?.selection || selectionKey(plan.selection) !== id) return false;
    return !Object.hasOwn(plan.settings.get(id)?.process ?? {}, edit.key);
  });
  const projection: ProcessProjection = { global: process, plate: null };
  return { after: { ...state, globalProcess }, affected: affected.map(({ id }) => id), projection };
}

export function emptyExceptions({ process, machine, filaments, local }: BoundOverrides) {
  return (
    !Object.keys(process).length &&
    !Object.keys(machine).length &&
    !local.length &&
    filaments.every((values) => !Object.keys(values).length)
  );
}

function changedProfile(profile: BoundOverrides, edit: ProcessEdit): BoundOverrides | undefined {
  if (edit.scope === "part") return changedPart(profile, edit);
  const process = changedValues(profile.process, edit);
  return process && { ...profile, process };
}

function changedPart(profile: BoundOverrides, edit: Extract<ProcessEdit, { scope: "part" }>) {
  const entries = profile.local.filter((entry) => sameAddress(entry, edit.part));
  if (entries.length > 1) return;
  const [previous] = entries;
  const values = changedValues(previous?.values ?? {}, edit);
  if (!values) return;
  if (!previous) {
    const { ref, volume } = edit.part;
    return { ...profile, local: [...profile.local, { ref, ...(volume && { volume }), values }] };
  }
  const local = Object.keys(values).length
    ? profile.local.map((entry) => (entry === previous ? { ...entry, values } : entry))
    : profile.local.filter((entry) => entry !== previous);
  return { ...profile, local };
}

function changePlate(state: EditorState, plate: Plate, plan: Plan, id: string, edit: ProcessEdit) {
  const profile = plan.settings.get(id) ?? emptyOverrides(edit.target.selection);
  const next = changedProfile(profile, edit);
  if (!next || JSON.stringify(next).length > CONTROL_BYTES) return;
  const settings = new Map(plan.settings);
  if (emptyExceptions(next)) settings.delete(id);
  else settings.set(id, next);
  const plates = state.plates.map((item) => (item === plate ? { ...plate, plan: { ...plan, settings } } : item));
  // Explicitly matching Global changes future inheritance, not the current SDK override map.
  const projection: ProcessProjection = {
    global: state.globalProcess[id] ?? {},
    plate: next.process,
    ...(edit.scope === "part" && { local: next.local }),
  };
  const inherited = explicit(projection.global, edit.key);
  const before = explicit(profile.process, edit.key) ?? inherited;
  const affected = edit.scope === "part" || before !== (edit.value ?? inherited) ? [plate.id] : [];
  return { after: { ...state, plates }, affected, projection };
}

export function stageProcessEdit(state: EditorState, edit: ProcessEdit) {
  const plate = state.plates.find(({ id }) => id === edit.plate);
  const plan = plate?.plan;
  if (!plate || !plan?.selection) return;
  const id = selectionKey(plan.selection);
  if (id !== selectionKey(edit.target.selection) || !validEdit(edit)) return;
  return edit.scope === "global" ? changeGlobal(state, id, edit) : changePlate(state, plate, plan, id, edit);
}
