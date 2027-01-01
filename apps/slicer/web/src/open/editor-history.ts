import type { PhysicalTargetSelection } from "../physical-target/selection";
import type { EditorPlateId, Plate } from "./editor-document";
import { newPlate } from "./editor-plates";
import { samePart } from "./part-placements";
import { samePhysicalTarget } from "./physical-target";

export interface PlateChange {
  readonly after: readonly Plate[];
  readonly affected: readonly EditorPlateId[];
}

export interface EditorState {
  readonly plates: readonly Plate[];
  readonly physicalTarget: PhysicalTargetSelection | null;
}

interface Edit {
  readonly before: EditorState;
  readonly after: EditorState;
  readonly affected: readonly EditorPlateId[];
}

export const emptyEditorState: EditorState = { plates: [], physicalTarget: null };
const HISTORY_LIMIT = 100;

/** The opened baseline is independent of bounded Undo and Redo. */
export class EditorHistory {
  #original = emptyEditorState;
  readonly #past: Edit[] = [];
  readonly #future: Edit[] = [];

  get baseline() {
    return this.#original;
  }

  open(imported: readonly { readonly number: number; readonly name: string | null }[], saved?: EditorState) {
    this.#original = saved ?? {
      physicalTarget: null,
      plates: imported.map(({ number, name }, index) => ({
        ...newPlate(`plate${index + 1}`, name),
        sourceNumber: number,
      })),
    };
    return this.#original;
  }

  controls(available: boolean) {
    return { undo: available && this.#past.length > 0, redo: available && this.#future.length > 0 };
  }

  record(change: Edit) {
    this.#future.length = 0;
    this.#past.push(change);
    if (this.#past.length > HISTORY_LIMIT) this.#past.shift();
  }

  replay(direction: "undo" | "redo") {
    const [from, to] = direction === "undo" ? [this.#past, this.#future] : [this.#future, this.#past];
    const change = from.pop();
    if (!change) return;
    to.push(change);
    return { state: direction === "undo" ? change.before : change.after, affected: change.affected };
  }

  hasChanges({ plates, physicalTarget }: EditorState) {
    const original = this.#original;
    return (
      !samePhysicalTarget(physicalTarget, original.physicalTarget) ||
      (plates !== original.plates &&
        (plates.length !== original.plates.length ||
          plates.some((plate, index) => !matchesOriginal(plate, original.plates[index]))))
    );
  }

  discard(previous: readonly Plate[]) {
    const affected = new Set([...previous, ...this.#original.plates].map(({ id }) => id));
    // Fresh memberships invalidate pending reads and rendered rows, even on an unchanged plate.
    const plates = this.#original.plates.map((plate) => ({ ...plate, membership: structuredClone(plate.membership) }));
    this.#original = { ...this.#original, plates };
    this.#clear();
    return { state: this.#original, affected };
  }

  close() {
    this.#original = emptyEditorState;
    this.#clear();
  }

  prepareCheckpoint(state: EditorState, changed: () => void) {
    return () => {
      this.#original = state;
      changed();
    };
  }

  #clear() {
    this.#past.length = 0;
    this.#future.length = 0;
  }
}

function matchesOriginal(
  { id, sourceNumber, name, locked, lockedParts, plan, membership }: Plate,
  original: Plate | undefined,
) {
  return (
    original?.id === id &&
    original.sourceNumber === sourceNumber &&
    original.name === name &&
    original.locked === locked &&
    sameLocks(original.lockedParts, lockedParts) &&
    samePlan(original.plan, plan) &&
    (membership === original.membership || JSON.stringify(membership) === JSON.stringify(original.membership))
  );
}

function sameLocks(a: Plate["lockedParts"], b: Plate["lockedParts"]) {
  return (
    a.length === b.length &&
    a.every((part, index) => {
      const candidate = b[index];
      return candidate !== undefined && samePart(part, candidate);
    })
  );
}

function samePlan(a: Plate["plan"], b: Plate["plan"]) {
  return a === b || JSON.stringify(a, withSettings) === JSON.stringify(b, withSettings);
}

function withSettings(_key: string, value: unknown) {
  return value instanceof Map ? Array.from(value) : value;
}
