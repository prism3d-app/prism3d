import type { BrowserSelection } from "@prism3d/shared/runtime";
import { CONTROL_BYTES, type Overrides, type PlateEdits, validEdits } from "./plate-input";

/** Allocated in the document, never read from 3MF or derived from display order. */
export type EditorPlateId = `plate${number}`;

export interface Plan {
  readonly selection: BrowserSelection | null;
  readonly edits: PlateEdits;
  readonly settings: ReadonlyMap<string, Overrides>;
}

export const emptyPlan: Plan = {
  selection: null,
  edits: { materials: [0], layerHeights: [] },
  settings: new Map(),
};

interface Plate {
  readonly id: EditorPlateId;
  readonly sourceNumber: number | null;
  readonly name: string | null;
  readonly plan: Plan | null;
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
  | { readonly type: "select"; readonly plate: EditorPlateId; readonly selection: BrowserSelection }
  | { readonly type: "edit"; readonly plate: EditorPlateId; readonly edits: PlateEdits }
  | {
      readonly type: "configure";
      readonly plate: EditorPlateId;
      readonly selection: BrowserSelection;
      readonly overrides: Overrides;
    }
  | { readonly type: "undo" }
  | { readonly type: "redo" };

type Change = {
  readonly before: readonly Plate[];
  readonly after: readonly Plate[];
  readonly affected: readonly EditorPlateId[];
};

export function selectionKey({ distributionId, key, slots }: BrowserSelection) {
  return JSON.stringify([distributionId, key, slots]);
}

function usableSelection({ distributionId, key, slots }: BrowserSelection) {
  return distributionId && key && Number.isInteger(slots) && slots >= 1 && slots <= 256;
}

function changePlan(
  command: Extract<DocumentCommand, { type: "select" | "edit" | "configure" }>,
  plan: Plan,
): Plan | undefined {
  if (command.type === "select") {
    return usableSelection(command.selection) ? { ...plan, selection: { ...command.selection } } : undefined;
  }
  if (command.type === "edit") {
    const { edits } = command;
    if (!validEdits(edits) || JSON.stringify(edits).length > CONTROL_BYTES) return;
    return { ...plan, edits: structuredClone(edits) };
  }
  return configure(plan, command.selection, command.overrides);
}

function configure(plan: Plan, selection: BrowserSelection, overrides: Overrides): Plan | undefined {
  const key = selectionKey(selection);
  if (!plan.selection || selectionKey(plan.selection) !== key) return;
  if (overrides.distributionId !== selection.distributionId || overrides.filaments.length !== selection.slots) return;
  if (JSON.stringify(overrides).length > CONTROL_BYTES) return;
  const settings = new Map(plan.settings);
  settings.set(key, structuredClone(overrides));
  return { ...plan, settings };
}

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
    return this.#current.map(({ id, name, sourceNumber }, index) => ({
      id,
      name,
      number: index + 1,
      sourceNumber,
      items: sourceNumber === null ? 0 : (counts.get(sourceNumber) ?? 0),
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
    const change = this.#stage(command);
    if (!change) return false;
    this.#future.length = 0;
    this.#past.push(change);
    if (this.#past.length > HISTORY_LIMIT) this.#past.shift();
    this.#apply(change.after, change.affected);
    return true;
  }

  #stage(command: Exclude<DocumentCommand, { type: "undo" | "redo" }>): Change | undefined {
    const before = this.#plates;
    if (command.type === "insert-plate") {
      if (!validIndex(command.index, before.length)) return;
      const id = this.#allocate();
      const after = before.toSpliced(command.index, 0, { id, sourceNumber: null, name: null, plan: null });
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
    this.#plates = plates;
    for (const id of affected) {
      this.#revisions.set(id, this.revision(id) + 1);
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
