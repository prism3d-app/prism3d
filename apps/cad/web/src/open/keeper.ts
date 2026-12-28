import { randomToken } from "../design/design";
import type { Draft, discardSaved, Keep, keepDraft } from "../drafts/drafts";
import { type PackageContent, writePackage } from "../package/package";
import type { SavedDesign } from "./saved-design";

/** Where an open design is kept until it is saved. */
export interface Place extends Pick<Draft, "id" | "profile" | "name" | "writer" | "isFromDevice" | "saved"> {
  /** The stamp it had when it was opened. */
  readonly seen?: string | undefined;
}

/** Whether the newest change is in this browser. `failed` means that only the open design has it. */
export type Kept = "writing" | "kept" | "failed";

export interface KeeperOptions {
  readonly place: Place;
  readonly keep: typeof keepDraft;
  readonly discard: typeof discardSaved;
  /** `id` is the unsaved design it is kept as now. */
  readonly tell: (kept: Kept, id: string) => void;
  readonly onFault: (error: unknown) => void;
}

/** Writes an open design to this browser, one write at a time. What is replaced while it waits is never written. */
export class Keeper {
  #id: string;
  #about: Pick<Draft, "name" | "saved">;
  #next: PackageContent | undefined;
  #writing: Promise<void> | undefined;

  constructor(private readonly options: KeeperOptions) {
    this.#id = options.place.id;
    this.#about = options.place;
  }

  /** Settles when nothing is left to write. It never fails. */
  get finished() {
    return this.#writing ?? Promise.resolve();
  }

  keep(content: PackageContent) {
    this.#next = content;
    this.options.tell("writing", this.#id);
    this.#writing ??= this.#write();
  }

  /** From the next write on, these are changes to that revision. */
  follow(name: string, saved: SavedDesign) {
    this.#about = { name, saved };
  }

  /** The design is in Library now. A change that comes in the meantime is written after it. */
  async discard() {
    while (this.#writing) await this.#writing;
    this.#writing = this.#discard();
    await this.#writing;
  }

  async #discard() {
    const { writer, seen } = this.options.place;
    try {
      await this.options.discard({ id: this.#id, writer, seen });
    } catch (error) {
      this.options.onFault(error);
    }
    this.#writing = undefined;
    if (this.#next) this.#writing = this.#write();
  }

  async #write() {
    let kept: Kept = "kept";
    while (this.#next) {
      const content = this.#next;
      this.#next = undefined;
      kept = await this.#put(content);
    }
    this.#writing = undefined;
    this.options.tell(kept, this.#id);
  }

  async #put(content: PackageContent): Promise<Kept> {
    try {
      const file = await writePackage(content);
      if (!file) return "failed";
      const draft: Keep = {
        ...this.options.place,
        id: this.#id,
        name: this.#about.name,
        saved: this.#about.saved,
        editedAt: Date.now(),
        stamp: randomToken(),
      };
      this.#id = await this.options.keep(draft, file, randomToken());
      return "kept";
    } catch (error) {
      this.options.onFault(error);
      return "failed";
    }
  }
}
