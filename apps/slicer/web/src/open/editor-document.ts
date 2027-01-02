import type { PhysicalTargetSelection } from "../physical-target/selection";
import { changeMaterial, forHardware } from "../profiles/generic";
import { editedMembership, type PartEdit } from "./edited-membership";
import { type CopyRequest, copyMembership } from "./editor-copy";
import { type DraftEdit, stageDraftEdit } from "./editor-draft";
import {
  type DocumentSnapshot,
  EditorHistory,
  type EditorState,
  emptyEditorState,
  type PlateChange,
  restoredState,
  snapshotOf,
} from "./editor-history";
import { type StagePartMove, stageTransfer } from "./editor-move";
import type { PlanCopy } from "./editor-part-plans";
import { type PlateCommand, plateViews, stagePlateCommand, updateMembership } from "./editor-plates";
import { type ProcessEdit, stageProcessEdit } from "./editor-process";
import { type ProfileEdit, stageProfileEdit } from "./editor-profile";
import { EditorRevisions } from "./editor-revisions";
import { changePartLocks } from "./part-locks";
import { containsPart, type PartMembership, type PartRef } from "./part-membership";
import { readPhysicalTarget, samePhysicalTarget } from "./physical-target";
import { globalKnown, rememberSelection } from "./profile-namespace";

/** Allocated in the document, never read from 3MF or derived from display order. */
export type EditorPlateId = `plate${number}`;

export type { DocumentSnapshot } from "./editor-history";

export type DocumentCommand = PlateCommand | { readonly type: "undo" } | { readonly type: "redo" };

export { MAX_PLATE_NAME, type Plate } from "./editor-plates";

/** The app owns an ordered overlay on immutable worker source data. One history covers the overlay and plans. */
export class EditorDocument {
  #state = emptyEditorState;
  #nextPlate = 1;
  #nextCopy = 1;
  #plainBodies: number | undefined;
  // Unlike a history entry, this identity never comes back after undo or redo.
  #editStamp = {};
  readonly #history = new EditorHistory();
  readonly revisions = new EditorRevisions();
  invalidateServer: ((plate: EditorPlateId) => void) | undefined;

  constructor(
    private readonly available: () => boolean,
    private readonly changed: () => void,
    private readonly writable: () => boolean = available,
  ) {}

  open(
    imported: readonly { readonly number: number; readonly name: string | null; readonly items?: number }[],
    snapshot?: DocumentSnapshot,
    saved?: DocumentSnapshot,
    plain = false,
  ) {
    this.#editStamp = {};
    this.#plainBodies = plain ? (imported[0]?.items ?? 0) : undefined;
    const opened = this.#history.open(imported, saved && restoredState(saved));
    this.#state = snapshot ? restoredState(snapshot) : opened;
    this.#nextPlate = snapshot?.nextPlate ?? saved?.nextPlate ?? opened.plates.length + 1;
    this.#nextCopy = snapshot?.nextCopy ?? saved?.nextCopy ?? 1;
  }

  get plainSource() {
    return this.#plainBodies !== undefined;
  }
  view(imported: readonly { readonly number: number; readonly items: number }[]) {
    return this.available() ? plateViews(this.#state.plates, imported) : [];
  }

  get physicalTarget() {
    return this.available() ? this.#state.physicalTarget : null;
  }

  get printSetup() {
    return this.available() ? this.#state.printSetup : undefined;
  }
  selectMaterial = (material: string) => {
    const change = this.writable() && changeMaterial(this.#state, material);
    return !!change && this.#commit(change.after, change.affected);
  };
  setPhysicalTarget = (target: PhysicalTargetSelection | null) => {
    if (!this.writable()) return false;
    const physicalTarget = target === null ? null : readPhysicalTarget(target);
    if (physicalTarget === undefined || samePhysicalTarget(this.#state.physicalTarget, physicalTarget)) return false;
    const printSetup = forHardware(this.#state, physicalTarget);
    return this.#commit(
      { ...this.#state, physicalTarget, printSetup },
      this.#state.plates.map(({ id }) => id),
    );
  };

  get history() {
    return this.#history.controls(this.available());
  }
  get editStamp() {
    return this.#editStamp;
  }
  get hasChanges() {
    return this.available() && this.#history.hasChanges(this.#state);
  }
  stageDiscard() {
    if (!this.hasChanges) return;
    const stamp = this.#editStamp;
    return () => {
      if (stamp !== this.#editStamp || !this.available()) return false;
      const { state, affected } = this.#history.discard(this.#state.plates);
      this.#apply(state, affected);
      return true;
    };
  }

  read(id: EditorPlateId) {
    return this.available() ? this.#state.plates.find((plate) => plate.id === id) : undefined;
  }
  snapshot(baseline = false): DocumentSnapshot {
    return snapshotOf(baseline ? this.#history.baseline : this.#state, this.#nextPlate, this.#nextCopy);
  }
  globalKnown = (key: string) => globalKnown(this.#state, key);
  globalProcess = (key: string) => this.#state.globalProcess[key] ?? {};
  get draftProcess() {
    return this.#state.draftProcess;
  }
  changeDraft(edit: DraftEdit) {
    const change = this.writable() && stageDraftEdit(this.#state, edit);
    if (change === "dependency") return change;
    return change && this.#commit(change.after, change.affected) ? ("changed" as const) : ("invalid" as const);
  }
  stageSettings(edit: ProcessEdit | ProfileEdit) {
    const stamp = this.#editStamp;
    if (!this.writable()) return;
    const change =
      "mode" in edit ? stageProfileEdit(this.#state, edit, this.#plainBodies) : stageProcessEdit(this.#state, edit);
    if (!change || typeof change === "string") return change;
    const commit = () => this.#editStamp === stamp && this.writable() && this.#commit(change.after, change.affected);
    // Inspection gets copies of the staged scope and its invalidation set, never the history entry.
    const { projection, affected } = change;
    return Object.assign(commit, structuredClone({ projection, affected }));
  }
  capture() {
    const stamp = this.#editStamp;
    return {
      document: this.snapshot(),
      current: () => this.available() && this.#editStamp === stamp,
      checkpoint: this.#history.prepareCheckpoint(this.#state, this.changed),
    };
  }

  untilEdited(id: EditorPlateId) {
    return this.read(id) ? this.revisions.untilEdited(id) : undefined;
  }

  command(command: DocumentCommand): boolean {
    if (!this.writable()) return false;
    if (command.type === "undo" || command.type === "redo") {
      const replay = this.#history.replay(command.type);
      if (!replay) return false;
      this.#apply(replay.state, replay.affected);
      return true;
    }
    const { plates } = this.#state;
    const before = command.type === "select" ? rememberSelection(plates, command) : plates;
    const change = stagePlateCommand(command, before, `plate${this.#nextPlate}`, this.#plainBodies);
    if (!change) return false;
    if (command.type === "insert-plate") this.#nextPlate++;
    return this.#commitPlates(change);
  }

  #commitPlates({ after, affected }: PlateChange) {
    return this.#commit({ ...this.#state, plates: after }, affected);
  }

  #commit(after: EditorState, affected: readonly EditorPlateId[]) {
    this.#history.record({ before: this.#state, after, affected });
    this.#apply(after, affected);
    return true;
  }

  editParts(edit: PartEdit) {
    if (!this.writable()) return false;
    const changes = editedMembership(this.#state.plates, edit);
    return !!changes && this.#editMembership(changes, edit.type === "remove-part" ? [edit.part] : []);
  }

  setPartLock(id: EditorPlateId, parts: readonly PartRef[], locked: boolean) {
    const plate = this.writable() ? this.read(id) : undefined;
    if (!plate || !parts.every((part) => containsPart(plate, part))) return false;
    const lockedParts = changePartLocks(plate.lockedParts, parts, locked);
    if (lockedParts === plate.lockedParts) return false;
    const after = this.#state.plates.map((entry) => (entry === plate ? { ...plate, lockedParts } : entry));
    return this.#commitPlates({ after, affected: [] });
  }

  copyParts(id: EditorPlateId, requests: readonly CopyRequest[]) {
    const plate = this.writable() ? this.read(id) : undefined;
    const copy = plate && copyMembership(plate, requests, this.#nextCopy);
    if (!copy) return;
    this.#nextCopy = copy.nextCopy;
    this.#editMembership(new Map([[id, copy.membership]]), [], copy.planCopies);
    return copy.refs;
  }

  #editMembership(
    changes: ReadonlyMap<EditorPlateId, PartMembership>,
    removed: readonly PartRef[] = [],
    copies: readonly PlanCopy[] = [],
  ) {
    const after = this.#state.plates.map((plate) => {
      const membership = changes.get(plate.id);
      return membership ? updateMembership(plate, membership, removed, copies) : plate;
    });
    return this.#commitPlates({ after, affected: Array.from(changes.keys()) });
  }

  beginMove(from: EditorPlateId, part: PartRef): StagePartMove {
    return this.beginTransfer(from, [part], true);
  }
  beginTransfer(from: EditorPlateId, parts: readonly PartRef[], manual = false) {
    const stamp = this.#editStamp;
    const current = () => this.writable() && this.#editStamp === stamp;
    const commit = (change: PlateChange, allocated: boolean) => {
      if (allocated) this.#nextPlate++;
      this.#commitPlates(change);
    };
    const context = { plates: this.#state.plates, next: `plate${this.#nextPlate}`, current, commit } as const;
    return stageTransfer(context, from, parts, manual);
  }

  #apply(state: EditorState, affected: Iterable<EditorPlateId>) {
    const previousPlates = this.#state.plates;
    this.#state = state;
    this.#editStamp = {};
    for (const id of affected) {
      this.revisions.advance(id, previousPlates, state.plates);
      this.invalidateServer?.(id);
    }
    this.changed();
  }

  close() {
    this.revisions.clear();
    this.#state = emptyEditorState;
    this.#editStamp = {};
    this.#history.close();
    this.invalidateServer = undefined;
  }
}
