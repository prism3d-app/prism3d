import type { Profile } from "./wire";

/** One job's native profile selection, independent of a workshop preference. */
export class Choices {
  #entries: readonly Profile[] = [];
  #chosen: Profile | undefined;

  get entries() {
    return this.#entries;
  }

  get selected() {
    return this.#chosen ?? (this.#entries.length === 1 ? this.#entries[0] : undefined);
  }

  replace(entries: readonly Profile[]) {
    this.#entries = entries;
    if (this.#chosen && !entries.includes(this.#chosen)) this.#chosen = undefined;
  }

  choose(index: number) {
    this.#chosen = this.#entries[index];
  }
}
