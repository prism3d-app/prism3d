import type { SavedDesign } from "./saved-design";

/** Which revision in Library an open design is, and which state of the design that revision has. */
export class InLibrary {
  /** The state that each file was made from. */
  #packed = new WeakMap<Blob, number>();
  #number: number;

  /** `isChanged` when what is opened has changes that the revision does not. */
  constructor(
    public revision: SavedDesign | undefined,
    isChanged: boolean,
  ) {
    this.#number = isChanged ? 0 : 1;
  }

  /** It has the state with that number. */
  has(number: number) {
    return this.revision !== undefined && this.#number === number;
  }

  packed(file: Blob, number: number) {
    this.#packed.set(file, number);
  }

  /** Gives the number of the state that is saved now. No state has the number 0. */
  save(revision: SavedDesign, file: Blob) {
    this.revision = revision;
    this.#number = this.#packed.get(file) ?? 0;
    return this.#number;
  }

  /** A replacement worker opens the same design under a new number. */
  restart(before: number, after: number) {
    this.#number = this.has(before) ? after : 0;
    this.#packed = new WeakMap();
  }
}
