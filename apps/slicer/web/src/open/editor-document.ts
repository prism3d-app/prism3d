import { editedMembership, type PartEdit } from "./edited-membership";
import { changePlan, emptyPlan, type Plan, type PlanChange } from "./editor-plan";
import { emptyMembership, type PartMembership } from "./part-membership";

/** Allocated in the document, never read from 3MF or derived from display order. */
export type EditorPlateId = `plate${number}`;

interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly name: string | null;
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
const editedGeometry = (id: EditorPlateId, command: DocumentCommand) => (command.type === "rename-plate" ? [] : [id]);

function reorder(before: readonly Plate[], plate: Plate, from: number, to: number): Change | undefined {
  if (from === to || !validIndex(to, before.length - 1)) return;
  const after = before.toSpliced(from, 1).toSpliced(to, 0, plate);
  // Order changes neither the moved plate nor its siblings' slice input.
  return { before, after, affected: [] };
}

function updatePlate(
  command: Extract<DocumentCommand, { type: "rename-plate" | "select" | "edit" | "configure" }>,
  plate: Plate,
): Plate | undefined {
  if (command.type === "rename-plate") {
    const name = command.name === null ? null : command.name.trim();
    if (name === "" || (name && name.length > MAX_PLATE_NAME) || name === plate.name) return;
    return { ...plate, name };
  }
  const plan = changePlan(command, plate.plan ?? emptyPlan);
  return plan && { ...plate, plan };
}

/** The app owns an ordered overlay on immutable worker source data. One history covers the overlay and plans. */
export class EditorDocument {
  #plates: readonly Plate[] = [];
  #nextPlate = 1;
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
    if (snapshot) {
      const { plates, nextPlate } = snapshot;
      this.#plates = plates;
      this.#nextPlate = nextPlate;
    } else {
      this.#plates = imported.map(({ number, name }) => ({
        id: this.#allocate(),
        sourceNumber: number,
        name,
        plan: null,
        membership: emptyMembership,
      }));
    }
  }

  #allocate(): EditorPlateId {
    return `plate${this.#nextPlate++}`;
  }

  get #current() {
    return this.available() ? this.#plates : [];
  }

  view(imported: readonly { readonly number: number; readonly items: number }[]) {
    const counts = new Map(imported.map(({ number, items }) => [number, items]));
    return this.#current.map(({ id, name, sourceNumber, membership }, index) => ({
      id,
      name,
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
    return this.#current.find((plate) => plate.id === id);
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

  #stage(command: Exclude<DocumentCommand, { type: "undo" | "redo" }>): Change | undefined {
    const before = this.#plates;
    if (command.type === "insert-plate") {
      if (!validIndex(command.index, before.length)) return;
      const id = this.#allocate();
      const after = before.toSpliced(command.index, 0, {
        id,
        sourceNumber: null,
        name: null,
        plan: null,
        membership: emptyMembership,
      });
      return { before, after, affected: [id] };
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
    return { before, after: before.with(index, updated), affected: editedGeometry(plate.id, command) };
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
    this.#past.length = 0;
    this.#future.length = 0;
    this.invalidateServer = undefined;
  }
}

function membershipOf(plates: readonly Plate[], id: EditorPlateId) {
  return plates.find((plate) => plate.id === id)?.membership;
}
