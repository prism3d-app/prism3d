import { editedMembership, type PartEdit } from "./edited-membership";
import { type StagePartMove, stagePartMove } from "./editor-move";
import { changePlan, emptyPlan, type Plan, type PlanChange } from "./editor-plan";
import { emptyMembership, type PartMembership, type PartRef } from "./part-membership";

/** Allocated in the document, never read from 3MF or derived from display order. */
export type EditorPlateId = `plate${number}`;

export interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly name: string | null;
  readonly locked: boolean;
  readonly plan: Plan | null;
  readonly membership: PartMembership;
}

export interface DocumentSnapshot {
  readonly plates: readonly Plate[];
  readonly nextPlate: number;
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

type Change = {
  readonly before: readonly Plate[];
  readonly after: readonly Plate[];
  readonly affected: readonly EditorPlateId[];
};

const validIndex = (index: number, max: number) => Number.isInteger(index) && index >= 0 && index <= max;
export const MAX_PLATE_NAME = 256;
const HISTORY_LIMIT = 100;
const validName = (name: string | null) => name === null || (name.length > 0 && name.length <= MAX_PLATE_NAME);
const affectedBy = (id: EditorPlateId, command: DocumentCommand) =>
  command.type === "rename-plate" || command.type === "set-plate-lock" ? [] : [id];

function newPlate(id: EditorPlateId, name: string | null = null): Plate {
  return { id, sourceNumber: null, name, locked: false, plan: null, membership: emptyMembership };
}

function reorder(before: readonly Plate[], plate: Plate, from: number, to: number): Change | undefined {
  if (from === to || !validIndex(to, before.length - 1)) return;
  const after = before.toSpliced(from, 1).toSpliced(to, 0, plate);
  // Order changes neither the moved plate nor its siblings' slice input.
  return { before, after, affected: [] };
}

function updatePlate(
  command: Extract<DocumentCommand, { type: "rename-plate" | "set-plate-lock" | "select" | "edit" | "configure" }>,
  plate: Plate,
): Plate | undefined {
  if (command.type === "rename-plate") {
    const name = command.name === null ? null : command.name.trim();
    if (!validName(name) || name === plate.name) return;
    return { ...plate, name };
  }
  if (command.type === "set-plate-lock") {
    return command.locked === plate.locked ? undefined : { ...plate, locked: command.locked };
  }
  const plan = changePlan(command, plate.plan ?? emptyPlan);
  return plan && { ...plate, plan };
}

/** The app owns an ordered overlay on immutable worker source data. One history covers the overlay and plans. */
export class EditorDocument {
  #plates: readonly Plate[] = [];
  #nextPlate = 1;
  // Unlike a history snapshot, this identity never comes back after undo or redo.
  #moveStamp = {};
  readonly #past: Change[] = [];
  readonly #future: Change[] = [];
  // Revisions and signals are invocation state. History never rolls either back.
  readonly #revisions = new Map<EditorPlateId, number>();
  readonly #geometry = new Map<EditorPlateId, number>();
  readonly #signals = new Map<EditorPlateId, AbortController>();
  invalidateServer: ((plate: EditorPlateId) => void) | undefined;

  constructor(
    private readonly available: () => boolean,
    private readonly changed: () => void,
  ) {}

  open(imported: readonly { readonly number: number; readonly name: string | null }[], snapshot?: DocumentSnapshot) {
    this.#moveStamp = {};
    if (snapshot) {
      const { plates, nextPlate } = snapshot;
      this.#plates = plates;
      this.#nextPlate = nextPlate;
    } else {
      this.#plates = imported.map(({ number, name }) => ({
        id: `plate${this.#nextPlate++}`,
        sourceNumber: number,
        name,
        locked: false,
        plan: null,
        membership: emptyMembership,
      }));
    }
  }

  view(imported: readonly { readonly number: number; readonly items: number }[]) {
    if (!this.available()) return [];
    const counts = new Map(imported.map(({ number, items }) => [number, items]));
    return this.#plates.map(({ id, name, locked, sourceNumber, membership }, index) => ({
      id,
      name,
      locked,
      number: index + 1,
      sourceNumber,
      items:
        (sourceNumber === null ? 0 : (counts.get(sourceNumber) ?? 0)) -
        membership.excluded.length +
        membership.added.length,
    }));
  }

  get history() {
    return { undo: this.available() && this.#past.length > 0, redo: this.available() && this.#future.length > 0 };
  }

  read(id: EditorPlateId) {
    return this.available() ? this.#plates.find((plate) => plate.id === id) : undefined;
  }

  snapshot(): DocumentSnapshot {
    return structuredClone({ plates: this.#plates, nextPlate: this.#nextPlate });
  }

  revision(id: EditorPlateId) {
    return this.#revisions.get(id) ?? 0;
  }

  geometryRevision(id: EditorPlateId) {
    return this.#geometry.get(id) ?? 0;
  }

  untilEdited(id: EditorPlateId) {
    if (!this.read(id)) return;
    const controller = this.#signals.get(id) ?? new AbortController();
    this.#signals.set(id, controller);
    return controller.signal;
  }

  command(command: DocumentCommand): boolean {
    if (!this.available()) return false;
    if (command.type === "undo") return this.#replay(this.#past, this.#future, "before");
    if (command.type === "redo") return this.#replay(this.#future, this.#past, "after");
    return this.#commit(this.#stage(command));
  }

  #commit(change: Change | undefined) {
    if (!change) return false;
    this.#future.length = 0;
    this.#past.push(change);
    if (this.#past.length > HISTORY_LIMIT) this.#past.shift();
    this.#apply(change.after, change.affected);
    return true;
  }

  editParts(edit: PartEdit) {
    if (!this.available()) return false;
    const changes = editedMembership(this.#plates, edit);
    if (!changes) return false;
    const after = this.#plates.map((plate) => {
      const membership = changes.get(plate.id);
      return membership ? { ...plate, membership } : plate;
    });
    return this.#commit({ before: this.#plates, after, affected: Array.from(changes.keys()) });
  }

  beginMove(from: EditorPlateId, part: PartRef): StagePartMove {
    const stamp = this.#moveStamp;
    const current = () => this.available() && this.#moveStamp === stamp;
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

  #stage(command: Exclude<DocumentCommand, { type: "undo" | "redo" }>): Change | undefined {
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
    const affected = [plate.id];
    if (command.type === "remove-plate") {
      if (before.length === 1) return;
      return { before, after: before.toSpliced(index, 1), affected };
    }
    const updated = updatePlate(command, plate);
    if (!updated) return;
    return { before, after: before.with(index, updated), affected: affectedBy(plate.id, command) };
  }

  #replay(from: Change[], to: Change[], state: "before" | "after") {
    const change = from.pop();
    if (!change) return false;
    to.push(change);
    this.#apply(change[state], change.affected);
    return true;
  }

  #apply(plates: readonly Plate[], affected: readonly EditorPlateId[]) {
    const previousPlates = this.#plates;
    this.#plates = plates;
    this.#moveStamp = {};
    for (const id of affected) {
      const revision = this.revision(id) + 1;
      this.#revisions.set(id, revision);
      if (membershipOf(plates, id) !== membershipOf(previousPlates, id)) this.#geometry.set(id, revision);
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
    this.#revisions.clear();
    this.#plates = [];
    this.#moveStamp = {};
    this.#past.length = 0;
    this.#future.length = 0;
    this.invalidateServer = undefined;
  }
}

function membershipOf(plates: readonly Plate[], id: EditorPlateId) {
  return plates.find((plate) => plate.id === id)?.membership;
}
