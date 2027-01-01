import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { EditorPlateId, Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { emptyOverrides, type Plan, selectionKey } from "./editor-plan";
import { type BoundOverrides, nativeOverrides } from "./part-plan";

export function knownProfile({ plan }: Plate, key: string) {
  return !!plan && (plan.settings.has(key) || (!!plan.selection && selectionKey(plan.selection) === key));
}

export function globalKnown(state: EditorState, key: string) {
  return Object.hasOwn(state.globalProcess, key) || state.plates.some((plate) => knownProfile(plate, key));
}

/** The active pin is itself evidence of a visit. Preserve that evidence on departure even after a reset. */
export function rememberSelection(
  plates: readonly Plate[],
  edit: { readonly plate: EditorPlateId; readonly selection: BrowserSelection },
) {
  const index = plates.findIndex(({ id }) => id === edit.plate);
  const plate = plates[index];
  const plan = plate?.plan;
  if (!plate || !plan?.selection) return plates;
  const key = selectionKey(plan.selection);
  if (key === selectionKey(edit.selection) || plan.settings.has(key)) return plates;
  const settings = new Map(plan.settings).set(key, emptyOverrides(plan.selection));
  return plates.with(index, { ...plate, plan: { ...plan, settings } });
}

export function native(
  plan: Plan,
  selection: BrowserSelection,
  source: number | null,
  plain: boolean,
  local?: BoundOverrides["local"],
) {
  const profile = plan.settings.get(selectionKey(selection)) ?? emptyOverrides(selection);
  return nativeOverrides(local ? { ...profile, local } : profile, source, plain);
}
