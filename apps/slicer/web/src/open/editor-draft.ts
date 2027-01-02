import { draftDependenciesFit, isDraftValues, validDraftScopes } from "../settings/draft-fields";
import { profileValues } from "../settings/profile-values";
import { draftPart, isPartKey, withDraftParts } from "./draft-parts";
import type { Plate } from "./editor-document";
import type { EditorState } from "./editor-history";
import { changedValues, type ProcessEdit } from "./editor-process";
import type { PartRef } from "./part-membership";
import { samePart } from "./part-placements";
import type { Overrides } from "./plate-input";

export type DraftEdit = Pick<ProcessEdit, "plate" | "key" | "value"> & { readonly scope: "global" | "plate" | PartRef };

/** A pin supersedes draft intent without converting it into native overrides. */
export function activeDraft(plate: Plate | undefined, global: Overrides["process"]) {
  if (!plate || plate.plan?.selection) return false;
  return (
    !!plate.draftParts?.length || Object.keys(global).length > 0 || Object.keys(plate.draftProcess ?? {}).length > 0
  );
}

function updatePlate(state: EditorState, plate: Plate, updated: Plate) {
  const plates = state.plates.map((item) => (item === plate ? updated : item));
  return { after: { ...state, plates }, affected: [plate.id] };
}

function editPart(state: EditorState, plate: Plate, ref: PartRef, edit: DraftEdit) {
  if (!isPartKey(edit.key)) return;
  const previous = draftPart(plate, ref);
  if (!previous) return;
  const values = changedValues(previous, edit);
  if (!values || !isDraftValues(values)) return;
  const parts = (plate.draftParts ?? []).filter((entry) => !samePart(entry.ref, ref));
  if (Object.keys(values).length) parts.push({ ref: { ...ref }, values });
  return updatePlate(state, plate, withDraftParts(plate, parts));
}

export function stageDraftEdit(state: EditorState, edit: DraftEdit) {
  if (!profileValues(state.physicalTarget, state.printSetup)) return;
  const plate = state.plates.find(({ id }) => id === edit.plate);
  if (!plate || plate.plan?.selection) return;
  if (edit.scope !== "global" && edit.scope !== "plate") return editPart(state, plate, edit.scope, edit);
  const global = edit.scope === "global";
  const { draftProcess: previous = {}, ...base } = plate;
  const draftProcess = changedValues(global ? state.draftProcess : previous, edit);
  if (!draftProcess || !isDraftValues(draftProcess)) return;
  if (global) {
    if (!validDraftScopes(draftProcess, state.plates)) return "dependency";
    const affected = state.plates.filter(({ plan }) => !plan?.selection).map(({ id }) => id);
    return { after: { ...state, draftProcess }, affected };
  }
  if (!draftDependenciesFit(state.draftProcess, draftProcess)) return "dependency";
  const updated = Object.keys(draftProcess).length ? { ...base, draftProcess } : base;
  return updatePlate(state, plate, updated);
}
