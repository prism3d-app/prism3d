import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import { accepts, type Binding, describeFields, type Field, matches } from "../settings/intent";
import type { EditorPlateId, Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { changePlan, emptyOverrides, emptyPlan, type Plan, selectionKey } from "./editor-plan";
import { emptyExceptions, type ProcessProjection, replaceGlobal } from "./editor-process";
import { type BoundOverrides, sameAddress } from "./part-plan";
import { type Overrides, validEdits } from "./plate-input";
import { globalKnown, knownProfile, rememberSelection } from "./profile-namespace";

type Values = Overrides["process"];

interface Translation {
  readonly global: Values;
  readonly plate: Values;
  readonly local: Overrides["local"];
  readonly bindings: readonly Binding[];
}

export type ProfileRequest = {
  readonly selection: BrowserSelection;
  readonly global?: Values;
  readonly materials?: readonly number[];
} & (
  | { readonly mode: "restore"; readonly translated?: Translation; readonly revalidate?: true }
  | { readonly mode: "keep" | "profile"; readonly translated?: never; readonly revalidate?: never }
);

export type ProfileEdit = ProfileRequest & {
  readonly plate: EditorPlateId;
  readonly settings: readonly Setting[];
  /** Only a verified pair of native contexts permits carrying exceptions. */
  readonly carry: boolean;
};

function sameValues(a: Values, b: Values) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && b[key] === value)
  );
}

function translationFields(settings: readonly Setting[], bindings: readonly Binding[]) {
  const fields = describeFields(settings, bindings);
  const allowed = new Map<string, Field>();
  for (const field of fields) {
    if (!field.binding || field.rule.scope !== "process") continue;
    // A unique binding per native key is not enough if two keys claim the same meaning and role.
    const query = { site: { scope: "process" }, field: field.binding } as const;
    if (fields.filter((other) => matches(other, query)).length === 1) allowed.set(field.rule.key, field);
  }
  return allowed;
}

function reviewed(settings: readonly Setting[], { bindings, plate, local }: Translation, global?: Values) {
  if (!bindings?.length) return false;
  const fields = translationFields(settings, bindings);
  function valid(values: Values, part = false) {
    return Object.entries(values).every(([key, value]) => {
      const field = fields.get(key);
      return field && (!part || field.binding?.local) && accepts(field.rule, value);
    });
  }
  return (!global || valid(global)) && valid(plate) && Object.values(local).every((values) => valid(values, true));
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

function carriedProfile(before: Plan, edit: ProfileEdit, source: string | null, key: string) {
  if (!edit.carry || !source || source === key) return;
  const profile = before.settings.get(source);
  return profile && !emptyExceptions(profile) ? profile : undefined;
}

function switchedPlan(before: Plan, edit: ProfileEdit, source: string | null, key: string) {
  const edits = routed(before, edit);
  if (!edits) return "material";
  const plan = { ...before, selection: edit.selection, edits };
  const carry = carriedProfile(before, edit, source, key);
  if (!carry) return plan;
  const stored = before.settings.get(key);
  // Neither process choice authorizes replacing a different set of exceptions. Restore can still use it.
  if (stored) return sameExceptions(stored, carry) ? plan : "conflict";
  return { ...plan, settings: new Map(before.settings).set(key, carry) };
}

function seedProfile(state: EditorState, plate: Plate, edit: ProfileEdit, plan: Plan, plainBodies?: number) {
  const { selection, translated } = edit;
  const key = selectionKey(selection);
  if (edit.mode !== "restore" || !translated || knownProfile(plate, key)) return { plan };
  const global = globalKnown(state, key) ? undefined : translated.global;
  if (!reviewed(edit.settings, translated, global)) return "settings";
  const overrides = { ...emptyOverrides(selection), process: translated.plate, local: translated.local };
  const command = { type: "configure", selection, overrides } as const;
  const seeded = changePlan(command, plan, plate.sourceNumber, plainBodies);
  return seeded ? { plan: seeded, global } : "localSettings";
}

function desiredGlobal(state: EditorState, edit: ProfileEdit, source: string | null, stored: Values) {
  if (edit.mode === "profile") return edit.global ?? (source && !edit.carry ? stored : {});
  if (edit.mode === "keep" && source) return state.globalProcess[source] ?? {};
  return stored;
}

function switchedGlobal(state: EditorState, edit: ProfileEdit, source: string | null, key: string, seed?: Values) {
  const stored = state.globalProcess[key] ?? {};
  const global = seed ?? desiredGlobal(state, edit, source, stored);
  const unchanged = sameValues(stored, global);
  if (source === key && unchanged) return "unchanged";
  if (!unchanged && state.plates.some((other) => other.id !== edit.plate && knownProfile(other, key)))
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

function profileChange(state: EditorState, edit: ProfileEdit, plainBodies?: number) {
  const previous = rememberSelection(state.plates, edit);
  const plate = previous.find(({ id }) => id === edit.plate);
  if (!plate) return "selection";
  const before = plate.plan ?? emptyPlan;
  const source = before.selection && selectionKey(before.selection);
  const key = selectionKey(edit.selection);
  if (edit.revalidate && source !== key) return "selection";
  const switched = switchedPlan(before, edit, source, key);
  if (typeof switched === "string") return switched;
  const seed = seedProfile(state, plate, edit, switched, plainBodies);
  if (typeof seed === "string") return seed;
  const { plan } = seed;
  const values = switchedGlobal(state, edit, source, key, seed.global);
  if (typeof values === "string") return values;
  return { plate, previous, plan, source, key, ...values };
}

export function stageProfileEdit(state: EditorState, edit: ProfileEdit, plainBodies?: number) {
  const change = profileChange(state, edit, plainBodies);
  if (typeof change === "string") return change;
  const { plate, previous, plan, source, key, stored, global, globalProcess } = change;
  const plates = previous.map((item) => (item === plate ? { ...plate, plan } : item));
  const projection = destination(plan, key, global);
  const explicit = projection.plate;
  const masked = source === key && sameValues({ ...stored, ...explicit }, { ...global, ...explicit });
  return { after: { ...state, plates, globalProcess }, affected: masked ? [] : [plate.id], projection };
}
