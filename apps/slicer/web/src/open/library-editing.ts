import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { inspectSaveLease, takeSaveLease } from "./library-lease";
import type { OpenModel } from "./open-model";

type Held = Extract<Awaited<ReturnType<typeof takeSaveLease>>, { status: "held" }>;
type State = "checking" | "held" | "locked" | "unavailable" | "preview";
const refreshAfter = 5 * 60_000;
const edits = new WeakMap<OpenModel, LibraryEditing>();

class LibraryEditing {
  state: State = "checking";
  #lease: Held | undefined;
  #pending: Promise<string | undefined> | undefined;
  #lastTried = 0;
  #requestedLease = false;

  constructor(
    readonly runtime: BrowserRuntime,
    readonly from: SavedRevision,
    private readonly lifetime: AbortController,
    private readonly changed: () => void,
    readonly isPreview = false,
  ) {
    const { signal } = lifetime;
    globalThis.addEventListener?.(
      "pagehide",
      () => {
        this.#lease?.release(true);
        this.#lease = undefined;
        if (this.state === "held") this.state = "checking";
      },
      { signal },
    );
    globalThis.addEventListener?.(
      "pageshow",
      (event) => {
        if ((event as PageTransitionEvent).persisted && this.#requestedLease && this.state !== "locked")
          void this.confirm();
      },
      { signal },
    );
  }

  confirm() {
    this.#requestedLease = true;
    this.#pending ??= this.#check().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  touch() {
    if (this.#requestedLease && (this.state === "held" || this.state === "unavailable")) {
      if (this.#lastTried + refreshAfter < Date.now()) void this.confirm();
    }
  }

  stop() {
    this.lifetime.abort();
  }

  async preview() {
    this.state = await inspectSaveLease(this.runtime, this.from, this.lifetime.signal);
    if (!this.lifetime.signal.aborted) this.changed();
  }

  get readOnly() {
    return this.state === "locked" || this.state === "checking" || (this.isPreview && this.state !== "held");
  }

  async #check() {
    if (this.lifetime.signal.aborted) return;
    const previous = this.state;
    this.#lastTried = Date.now();
    this.state = await this.#refresh();
    if (this.lifetime.signal.aborted) return;
    if (this.state !== previous) this.changed();
    return this.state === "held" ? this.#lease?.id : undefined;
  }

  async #refresh() {
    if (this.#lease) {
      const state = await this.#lease.renew();
      if (state === "locked") this.#lease = undefined;
      return state;
    }
    const answer = await takeSaveLease(this.runtime, this.from, this.lifetime.signal);
    if (answer.status === "held") this.#lease = answer;
    return answer.status;
  }
}

export function canEditLibrary(model: OpenModel) {
  return !edits.get(model)?.readOnly;
}

export function libraryEditing(model: OpenModel) {
  return edits.get(model);
}

/** Hold the server's edit lease for the open session, including visits to other Workspace pages. */
export function followLibraryRevision(
  model: OpenModel,
  runtime: BrowserRuntime,
  saved: SavedRevision,
  changed: () => void,
  preview = false,
) {
  const before = edits.get(model);
  if (before?.from.fileId === saved.fileId && before.from.projectId === saved.projectId) return;
  before?.stop();
  if (model.signal.aborted) return;
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const cleanup = { once: true, signal: lifetime.signal };
  model.signal.addEventListener("abort", stop, cleanup);
  runtime.sessionSignal?.addEventListener("abort", stop, cleanup);
  const edit = new LibraryEditing(runtime, saved, lifetime, changed, preview);
  edits.set(model, edit);
  return preview ? edit.preview() : edit.confirm();
}
