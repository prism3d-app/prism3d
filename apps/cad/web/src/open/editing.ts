import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { leaveLock, type Newer, readLock, readName, readNewer, takeLock } from "./library-lock";
import { LockSession } from "./lock-session";
import { profileOf, type SavedDesign } from "./saved-design";

/** A lock runs out after 30 minutes without this. */
const RENEW = 5 * 60_000;
const LOOK = 15_000;

/** Someone else, or the same person somewhere else, who has the design. */
export interface Holder {
  /** Their profile. */
  readonly by: string;
  readonly isSelf: boolean;
  /** Undefined when nobody can say. */
  readonly name: string | undefined;
}

/** Why the design can only be read. */
export interface ReadOnly {
  readonly holder: Holder;
  /** They have finished, and this is the newest revision when it is another one. */
  readonly finished?: Newer;
}

/**
 * Holds the file in Library that the design is a revision of, so that one session edits it at a time. When Library does
 * not answer the person can go on: their changes stay in the browser, and Library checks the lock again when they save.
 */
export class Editing {
  #saved: SavedDesign | undefined;
  #session: LockSession | undefined;
  #tell: () => void = () => undefined;
  #renewed = 0;
  #isAsking = false;
  #isOver = false;
  #looking: ReturnType<typeof setInterval> | undefined;
  #readOnly: ReadOnly | undefined;

  constructor(private readonly runtime: BrowserRuntime) {}

  /** Undefined while the person can edit. */
  get readOnly() {
    return this.#readOnly;
  }

  /** What Library knows this session by. */
  get session() {
    return this.#session?.id;
  }

  /** The design is that revision now. `tell` is called when `readOnly` changes. */
  async follow(saved: SavedDesign, tell: () => void) {
    const isSame = this.#saved?.fileId === saved.fileId;
    this.#saved = saved;
    this.#tell = tell;
    const profile = profileOf(this.runtime);
    if (isSame || !profile) return;
    const session = await LockSession.start(profile, saved.fileId, this.runtime.session?.remembered === true);
    if (this.#isOver) return session.end();
    this.#session = session;
    globalThis.addEventListener("pagehide", this.#leave);
    globalThis.addEventListener("pageshow", this.#return);
    await this.#take();
  }

  /** The person or an agent is at work. */
  touch() {
    if (!this.#readOnly && Date.now() - this.#renewed > RENEW) void this.#take();
  }

  /** Unlike local human editing, a model turn needs positive confirmation from Library. */
  async confirmAgentLock() {
    return !this.#isOver && !this.#readOnly && this.#renewed > 0 && (await this.#take()) === true;
  }

  /** Once the other has finished. It stays read-only when someone was faster. */
  async start() {
    const before = this.#readOnly;
    await this.#take();
    // Library did not answer, as when a design is opened without it.
    if (before?.finished && this.#readOnly === before) this.#show(undefined);
  }

  end() {
    if (this.#isOver) return;
    this.#isOver = true;
    clearInterval(this.#looking);
    globalThis.removeEventListener("pagehide", this.#leave);
    globalThis.removeEventListener("pageshow", this.#return);
    this.#leave();
    this.#session?.end();
  }

  /** A browser can put the page back as it was. */
  #return = ({ persisted }: PageTransitionEvent) => {
    if (persisted && !this.#readOnly) void this.#take();
  };

  #leave = () => {
    if (this.#saved && this.#session && !this.#readOnly) leaveLock(this.runtime, this.#saved, this.#session.id);
  };

  async #take() {
    const [saved, session] = [this.#saved, this.#session];
    if (!saved || !session || this.#isAsking) return;
    this.#isAsking = true;
    const answer = await takeLock(this.runtime, saved, session.id);
    this.#isAsking = false;
    if (answer === "ours") {
      // It was closed in the meantime.
      if (this.#isOver) return leaveLock(this.runtime, saved, session.id);
      this.#renewed = Date.now();
      session.keep();
      this.#show(undefined);
      return true;
    }
    if (answer) await this.#watch(answer.by);
    return false;
  }

  async #watch(by: string) {
    const isSelf = by === profileOf(this.runtime);
    // Nothing may change from here on, also while the name is on its way.
    const unnamed: ReadOnly = { holder: { by, isSelf, name: undefined } };
    this.#show(unnamed);
    const name = isSelf ? undefined : await readName(this.runtime, by);
    if (name && this.#readOnly === unnamed) this.#show({ holder: { by, isSelf, name } });
  }

  #show(readOnly: ReadOnly | undefined) {
    if (this.#isOver) return;
    this.#readOnly = readOnly;
    clearInterval(this.#looking);
    if (readOnly) this.#looking = setInterval(() => void this.#look(readOnly), LOOK);
    this.#tell();
  }

  /** Whether the other has finished, or someone else began after that. */
  async #look(shown: ReadOnly) {
    const saved = this.#saved;
    if (!saved || this.#isAsking) return;
    const answer = await readLock(this.runtime, saved);
    if (!answer || this.#readOnly !== shown) return;
    if (answer === "free") return this.#finish(saved, shown);
    const isAnother = shown.finished || shown.holder.by !== answer.by;
    if (isAnother) await this.#watch(answer.by);
  }

  async #finish(saved: SavedDesign, shown: ReadOnly) {
    if (shown.finished) return;
    const finished = await readNewer(this.runtime, saved);
    // Without an answer it looks again.
    if (finished && this.#readOnly === shown) this.#show({ holder: shown.holder, finished });
  }
}
