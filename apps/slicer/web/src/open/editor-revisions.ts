import type { EditorPlateId, Plate } from "./editor-document";

function membershipOf(plates: readonly Plate[], id: EditorPlateId) {
  return plates.find((plate) => plate.id === id)?.membership;
}

/** Monotonic counters do not roll back with history. A plan change expires a slice, but not its drawn geometry. */
export class EditorRevisions {
  readonly #slice = new Map<EditorPlateId, number>();
  readonly #geometry = new Map<EditorPlateId, number>();
  readonly #signals = new Map<EditorPlateId, AbortController>();

  untilEdited(id: EditorPlateId) {
    const controller = this.#signals.get(id) ?? new AbortController();
    this.#signals.set(id, controller);
    return controller.signal;
  }

  slice(id: EditorPlateId) {
    return this.#slice.get(id) ?? 0;
  }

  geometry(id: EditorPlateId) {
    return this.#geometry.get(id) ?? 0;
  }

  advance(id: EditorPlateId, before: readonly Plate[], after: readonly Plate[]) {
    const revision = this.slice(id) + 1;
    this.#slice.set(id, revision);
    if (before !== after && membershipOf(before, id) !== membershipOf(after, id)) this.#geometry.set(id, revision);
    const previous = this.#signals.get(id);
    this.#signals.delete(id);
    previous?.abort();
  }

  clear() {
    for (const controller of this.#signals.values()) controller.abort();
    this.#signals.clear();
    this.#slice.clear();
    this.#geometry.clear();
  }
}
