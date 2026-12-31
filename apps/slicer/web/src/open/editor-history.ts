import type { EditorPlateId, Plate } from "./editor-document";
import { newPlate } from "./editor-plates";
import { samePart } from "./part-placements";

export interface PlateChange {
  readonly before: readonly Plate[];
  readonly after: readonly Plate[];
  readonly affected: readonly EditorPlateId[];
}

const HISTORY_LIMIT = 100;

/** The opened baseline is independent of bounded Undo and Redo. */
export class EditorHistory {
  #original: readonly Plate[] = [];
  readonly #past: PlateChange[] = [];
  readonly #future: PlateChange[] = [];

  get baseline() {
    return this.#original;
  }

  open(imported: readonly { readonly number: number; readonly name: string | null }[], saved?: readonly Plate[]) {
    this.#original =
      saved ??
      imported.map(({ number, name }, index) => ({
        ...newPlate(`plate${index + 1}`, name),
        sourceNumber: number,
      }));
    return this.#original;
  }

  controls(available: boolean) {
    return { undo: available && this.#past.length > 0, redo: available && this.#future.length > 0 };
  }

  record(change: PlateChange) {
    this.#future.length = 0;
    this.#past.push(change);
    if (this.#past.length > HISTORY_LIMIT) this.#past.shift();
  }

  replay(direction: "undo" | "redo") {
    const [from, to] = direction === "undo" ? [this.#past, this.#future] : [this.#future, this.#past];
    const change = from.pop();
    if (!change) return;
    to.push(change);
    return { plates: direction === "undo" ? change.before : change.after, affected: change.affected };
  }

  hasChanges(plates: readonly Plate[]) {
    return (
      plates !== this.#original &&
      (plates.length !== this.#original.length ||
        plates.some((plate, index) => !matchesOriginal(plate, this.#original[index])))
    );
  }

  discard(previous: readonly Plate[]) {
    const affected = new Set([...previous, ...this.#original].map(({ id }) => id));
    // Fresh memberships invalidate pending reads and rendered rows, even on an unchanged plate.
    this.#original = this.#original.map((plate) => ({ ...plate, membership: structuredClone(plate.membership) }));
    this.#clear();
    return { plates: this.#original, affected };
  }

  close() {
    this.#original = [];
    this.#clear();
  }

  prepareCheckpoint(plates: readonly Plate[], changed: () => void) {
    return () => {
      this.#original = plates;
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
