import { editedMembership, type PartEdit } from "./edited-membership";
import { type CopyRequest, copyMembership } from "./editor-copy";
import { EditorHistory, type PlateChange } from "./editor-history";
import { type StagePartMove, stagePartMove } from "./editor-move";
import type { PlanCopy } from "./editor-part-plans";
import type { Plan, PlanChange } from "./editor-plan";
import { newPlate, plateViews, reorder, updateMembership, updatePlate, validIndex } from "./editor-plates";
import { EditorRevisions } from "./editor-revisions";
import { changePartLocks } from "./part-locks";
import { containsPart, type PartMembership, type PartRef } from "./part-membership";

/** Allocated in the document, never read from 3MF or derived from display order. */
export type EditorPlateId = `plate${number}`;

export interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly name: string | null;
  readonly locked: boolean;
  readonly lockedParts: readonly PartRef[];
  readonly plan: Plan | null;
  readonly membership: PartMembership;
}

export interface DocumentSnapshot {
  readonly plates: readonly Plate[];
  readonly nextPlate: number;
  readonly nextCopy: number;
}

export type DocumentCommand =
  | { readonly type: "insert-plate"; readonly index: number }
  | { readonly type: "remove-plate"; readonly plate: EditorPlateId }
  | { readonly type: "reorder-plate"; readonly plate: EditorPlateId; readonly index: number }
  | { readonly type: "rename-plate"; readonly plate: EditorPlateId; readonly name: string | null }
  | { readonly type: "set-plate-lock"; readonly plate: EditorPlateId; readonly locked: boolean }
  | (PlanChange & { readonly plate: EditorPlateId })
  | { readonly type: "undo" }
  | { readonly type: "redo" };

export { MAX_PLATE_NAME } from "./editor-plates";

const changedPlans = (before: Plate, after: Plate) => (before.plan === after.plan ? [] : [before.id]);

/** The app owns an ordered overlay on immutable worker source data. One history covers the overlay and plans. */
export class EditorDocument {
  #plates: readonly Plate[] = [];
  #nextPlate = 1;
  #nextCopy = 1;
  #plainBodies: number | undefined;
  // Unlike a history entry, this identity never comes back after undo or redo.
  #editStamp = {};
  readonly #history = new EditorHistory();
  readonly revisions = new EditorRevisions();
  readonly #signals = new Map<EditorPlateId, AbortController>();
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
    const opened = this.#history.open(imported, saved?.plates);
    this.#plates = snapshot?.plates ?? opened;
    this.#nextPlate = snapshot?.nextPlate ?? saved?.nextPlate ?? opened.length + 1;
    this.#nextCopy = snapshot?.nextCopy ?? saved?.nextCopy ?? 1;
  }

  get plainSource() {
    return this.#plainBodies !== undefined;
  }
  view(imported: readonly { readonly number: number; readonly items: number }[]) {
    return this.available() ? plateViews(this.#plates, imported) : [];
  }

  get history() {
    return this.#history.controls(this.available());
  }
  get editStamp() {
    return this.#editStamp;
  }
  get hasChanges() {
    return this.available() && this.#history.hasChanges(this.#plates);
  }
  stageDiscard() {
    if (!this.hasChanges) return;
    const stamp = this.#editStamp;
    return () => {
      if (stamp !== this.#editStamp || !this.available()) return false;
      const { plates, affected } = this.#history.discard(this.#plates);
      this.#apply(plates, affected);
      return true;
    };
  }

  read(id: EditorPlateId) {
    return this.available() ? this.#plates.find((plate) => plate.id === id) : undefined;
  }

  snapshot(baseline = false): DocumentSnapshot {
    const plates = baseline ? this.#history.baseline : this.#plates;
    return structuredClone({ plates, nextPlate: this.#nextPlate, nextCopy: this.#nextCopy });
  }
  capture() {
    const stamp = this.#editStamp;
    return {
      document: this.snapshot(),
      current: () => this.available() && this.#editStamp === stamp,
      checkpoint: this.#history.prepareCheckpoint(this.#plates, this.changed),
    };
  }

  untilEdited(id: EditorPlateId) {
    if (!this.read(id)) return;
    const controller = this.#signals.get(id) ?? new AbortController();
    this.#signals.set(id, controller);
    return controller.signal;
  }

  command(command: DocumentCommand): boolean {
    if (!this.writable()) return false;
    if (command.type === "undo" || command.type === "redo") {
      const replay = this.#history.replay(command.type);
      if (!replay) return false;
      this.#apply(replay.plates, replay.affected);
      return true;
    }
    return this.#commit(this.#stage(command));
  }

  #commit(change: PlateChange | undefined) {
    if (!change) return false;
    this.#history.record(change);
    this.#apply(change.after, change.affected);
    return true;
  }

  editParts(edit: PartEdit) {
    if (!this.writable()) return false;
    const changes = editedMembership(this.#plates, edit);
    return !!changes && this.#editMembership(changes, edit.type === "remove-part" ? [edit.part] : []);
  }

  setPartLock(id: EditorPlateId, parts: readonly PartRef[], locked: boolean) {
    const plate = this.writable() ? this.read(id) : undefined;
    if (!plate || !parts.every((part) => containsPart(plate, part))) return false;
    const lockedParts = changePartLocks(plate.lockedParts, parts, locked);
    if (lockedParts === plate.lockedParts) return false;
    const before = this.#plates;
    const after = before.map((entry) => (entry === plate ? { ...plate, lockedParts } : entry));
    return this.#commit({ before, after, affected: [] });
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
    const after = this.#plates.map((plate) => {
      const membership = changes.get(plate.id);
      return membership ? updateMembership(plate, membership, removed, copies) : plate;
    });
    return this.#commit({ before: this.#plates, after, affected: Array.from(changes.keys()) });
  }

  beginMove(from: EditorPlateId, part: PartRef): StagePartMove {
    const stamp = this.#editStamp;
    const current = () => this.writable() && this.#editStamp === stamp;
    return (to) => {
      if (!current()) return;
      const source = this.read(from);
      if (!source) return;
      const target = to === null ? newPlate(`plate${this.#nextPlate}`, source.name) : this.read(to);
      if (!target) return;
      const move = stagePartMove(this.#plates, source, target, part);
      if (!move) return;
      return {
        confirmation: move.confirmation,
        apply: () => {
          if (!current()) return;
          if (to === null) this.#nextPlate++;
          this.#commit({ before: this.#plates, after: move.plates, affected: [from, target.id] });
          return target.id;
        },
      };
    };
  }

  #stage(command: Exclude<DocumentCommand, { type: "undo" | "redo" }>): PlateChange | undefined {
    const before = this.#plates;
    if (command.type === "insert-plate") {
      if (!validIndex(command.index, before.length)) return;
      const added = newPlate(`plate${this.#nextPlate++}`);
      return { before, after: before.toSpliced(command.index, 0, added), affected: [added.id] };
    }
    const index = before.findIndex(({ id }) => id === command.plate);
    const plate = before[index];
    if (!plate) return;
    if (command.type === "reorder-plate") return reorder(before, plate, index, command.index);
    if (command.type === "remove-plate") {
      if (before.length === 1) return;
      return { before, after: before.toSpliced(index, 1), affected: [plate.id] };
    }
    const updated = updatePlate(command, plate, this.#plainBodies);
    if (!updated) return;
    return { before, after: before.with(index, updated), affected: changedPlans(plate, updated) };
  }

  #apply(plates: readonly Plate[], affected: Iterable<EditorPlateId>) {
    const previousPlates = this.#plates;
    this.#plates = plates;
    this.#editStamp = {};
    for (const id of affected) {
      this.revisions.advance(id, previousPlates, plates);
      const previous = this.#signals.get(id);
      this.#signals.delete(id);
      previous?.abort();
      this.invalidateServer?.(id);
    }
    this.changed();
  }

  close() {
    for (const controller of this.#signals.values()) controller.abort();
    this.#signals.clear();
    this.revisions.clear();
    this.#plates = [];
    this.#editStamp = {};
    this.#history.close();
    this.invalidateServer = undefined;
  }
}
