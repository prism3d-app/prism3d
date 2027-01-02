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

function changedDraft(previous: Overrides["process"], edit: DraftEdit) {
  const values = changedValues(previous, edit);
  return isDraftValues(values) ? values : undefined;
}

function editPart(state: EditorState, plate: Plate, ref: PartRef, edit: DraftEdit) {
  if (!isPartKey(edit.key)) return;
  const previous = draftPart(plate, ref);
  if (!previous) return;
  const values = changedDraft(previous, edit);
  if (!values) return;
  const parts = (plate.draftParts ?? []).filter((entry) => !samePart(entry.ref, ref));
  if (Object.keys(values).length) parts.push({ ref: { ...ref }, values });
  return updatePlate(state, plate, withDraftParts(plate, parts));
}

function editGlobal(state: EditorState, edit: DraftEdit) {
  const draftProcess = changedDraft(state.draftProcess, edit);
  if (!draftProcess) return;
  if (!validDraftScopes(draftProcess, state.plates)) return "dependency";
  const affected = state.plates.filter(({ plan }) => !plan?.selection).map(({ id }) => id);
  return { after: { ...state, draftProcess }, affected };
}

function editPlate(state: EditorState, plate: Plate, edit: DraftEdit) {
  const { draftProcess: previous = {}, ...base } = plate;
  const draftProcess = changedDraft(previous, edit);
  if (!draftProcess) return;
  if (!draftDependenciesFit(state.draftProcess, draftProcess)) return "dependency";
  const updated = Object.keys(draftProcess).length ? { ...base, draftProcess } : base;
  return updatePlate(state, plate, updated);
}

export function stageDraftEdit(state: EditorState, edit: DraftEdit) {
  if (!profileValues(state.physicalTarget, state.printSetup)) return;
  const plate = state.plates.find(({ id }) => id === edit.plate);
  if (!plate || plate.plan?.selection) return;
  if (edit.scope === "global") return editGlobal(state, edit);
  if (edit.scope === "plate") return editPlate(state, plate, edit);
  return editPart(state, plate, edit.scope, edit);
}
