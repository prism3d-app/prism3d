import type { OpenSession } from "@prism3d/shared/runtime";
import { type Design, EMPTY_DESIGN, randomToken } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { Place } from "./keeper";
import type { SavedDesign } from "./saved-design";
import type { FromWorker, Refused, Shown, ToWorker } from "./worker-side";

export const CAD_ADDRESS = "/workspace/cad";

/** The part of a worker that is used here. */
export type DesignWorker = Pick<Worker, "postMessage" | "terminate" | "addEventListener">;

const startWorker = (): DesignWorker =>
  new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module", name: "cad" });

type Answer = Outcome<readonly string[]>;

/** Where the design comes from, and who to keep it for. */
export interface Origin {
  /** Where in Library its file is. */
  readonly saved?: SavedDesign | undefined;
  /** Whose changes to keep in this browser. Without it they are only in the open design. */
  readonly profile?: string | undefined;
  /** The unsaved design it goes on with, and its stamp. */
  readonly draft?: { readonly id: string; readonly stamp: string } | undefined;
}

/** How long a closed design may take to keep its last change, in milliseconds. */
const LAST_WRITE = 10_000;

/** The handle to one open design. Its worker holds the design and the engine, and runs until this is closed. */
export class OpenDesign implements OpenSession {
  readonly address = CAD_ADDRESS;
  /** Only the agent works on or stops. A design that is building is still just open. */
  readonly state = "open";
  readonly #listeners = new Set<() => void>();
  readonly #waiting = new Map<number, (answer: Answer | undefined) => void>();
  #asked = 0;
  #worker: DesignWorker | undefined;
  #shown: Shown;
  #isClosed = false;
  #hasChanged = false;
  /** An undo or redo was sent, and what it did has not been shown yet. */
  #isStepping = false;
  #lastWrite: ReturnType<typeof setTimeout> | undefined;
  #place: Place | undefined;
  #settle: (refused: Refused | undefined) => void = () => undefined;
  /** Settles once there is a design to show, with why there is not when the file cannot be opened. */
  readonly opened = new Promise<Refused | undefined>((resolve) => {
    this.#settle = resolve;
  });

  /** `source` is the design to start with, or a `.cad` file to read it from. */
  constructor(
    readonly name: string,
    private readonly source: Design | Blob,
    private readonly origin: Origin = {},
    private readonly start = startWorker,
  ) {
    const design = source instanceof Blob ? EMPTY_DESIGN : source;
    this.#shown = {
      state: { number: 1, design },
      canUndo: false,
      canRedo: false,
      isBuilding: true,
      failures: new Map(),
    };
    const { profile, draft } = origin;
    if (profile) {
      this.#place = { id: draft?.id ?? randomToken(), profile, name, writer: randomToken(), seen: draft?.stamp };
      globalThis.addEventListener("beforeunload", this.#warn);
    }
    this.#open();
  }

  get saved() {
    return this.origin.saved;
  }

  get isFromDevice() {
    return this.source instanceof Blob && !this.origin.saved && !this.origin.draft;
  }

  /** Has changes that this browser could not keep, so they end with this design. */
  get isAtRisk() {
    return this.#shown.kept === "failed";
  }

  /** The newest changes are not in this browser, or not yet. */
  get #isUnkept() {
    const { kept } = this.#shown;
    const isWaiting = this.#waiting.size > 0 || this.#isStepping;
    return Boolean(this.#place) && (isWaiting || kept === "writing" || kept === "failed");
  }

  /** Whether this browser has every change, once that is known. */
  settled() {
    return new Promise<boolean>((resolve) => {
      const finish = (isKept: boolean) => {
        clearTimeout(limit);
        unsubscribe();
        resolve(isKept);
      };
      const look = () => {
        if (this.isAtRisk || !this.#isUnkept) finish(!this.isAtRisk);
      };
      const limit = setTimeout(() => finish(false), LAST_WRITE);
      const unsubscribe = this.subscribe(look);
      look();
    });
  }

  /** The same object until something changes. */
  get shown() {
    return this.#shown;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Undefined when the worker stopped or the design closed before it answered. */
  run(command: unknown) {
    this.#asked += 1;
    const id = this.#asked;
    if (!this.#worker) return Promise.resolve(undefined);
    this.#hasChanged = true;
    this.#send({ type: "run", id, command, seen: this.#shown.state.number });
    return new Promise<Answer | undefined>((resolve) => this.#waiting.set(id, resolve));
  }

  undo() {
    this.#step("undo", this.#shown.canUndo);
  }

  redo() {
    this.#step("redo", this.#shown.canRedo);
  }

  #step(type: "undo" | "redo", isPossible: boolean) {
    this.#hasChanged = true;
    this.#isStepping = isPossible;
    this.#send({ type });
  }

  /** Try again after the engine stopped. When the worker itself is gone, another one opens the design as it was. */
  retry() {
    if (this.#isClosed) return;
    if (this.#worker) return this.#send({ type: "retry" });
    this.#show({ ...this.#shown, canUndo: false, canRedo: false, isBuilding: true, stopped: undefined });
    this.#open(this.#shown.unavailable ? undefined : this.#shown.state.design);
  }

  /** Nothing is heard from it after this. Its worker ends once the last change is kept. */
  close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#listeners.clear();
    globalThis.removeEventListener("beforeunload", this.#warn);
    if (!this.#place || !this.#hasChanged || !this.#worker) return this.#end();
    this.#send({ type: "close" });
    this.#dropAnswers();
    this.#lastWrite = setTimeout(() => this.#end(), LAST_WRITE);
  }

  /** `design` is what it has become since it was first opened. */
  #open(design?: Design) {
    const worker = this.start();
    this.#worker = worker;
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (worker === this.#worker) this.#receive(data);
    });
    // It could not be loaded, or something in it broke. The browser has already logged why.
    worker.addEventListener("error", () => {
      if (worker !== this.#worker) return;
      this.#fail("failed");
    });
    const { source } = this;
    const keeping = { place: this.#place, isChanged: this.#shown.kept !== undefined };
    if (source instanceof Blob) this.#send({ type: "read", file: source, design, ...keeping });
    else this.#send({ type: "open", design: design ?? source, ...keeping });
  }

  #send(message: ToWorker) {
    this.#worker?.postMessage(message);
  }

  #receive(message: FromWorker) {
    if (message.type === "closed") return this.#end();
    if (this.#isClosed) return;
    if (message.type === "shown") {
      this.#isStepping = false;
      this.#show(this.#afterFailure(message.shown));
      return this.#settle(undefined);
    }
    if (message.type === "refused") return this.#fail(message.reason);
    this.#waiting.get(message.id)?.(message.outcome);
    this.#waiting.delete(message.id);
    this.#tell();
  }

  /** While it is written again, changes that could not be kept are still only here. */
  #afterFailure(shown: Shown): Shown {
    if (this.#place && shown.draft) this.#place = { ...this.#place, id: shown.draft };
    return this.isAtRisk && shown.kept !== "kept" ? { ...shown, kept: "failed" } : shown;
  }

  /** Before it has opened, that says why. After that, the design can be tried again. */
  #fail(reason: Refused) {
    this.#end();
    if (this.#isClosed) return;
    // What was being written may not have been.
    const kept = this.#shown.kept === "writing" ? "failed" : this.#shown.kept;
    this.#show({ ...this.#shown, isBuilding: false, stopped: "fault", kept });
    this.#settle(reason);
  }

  #end() {
    clearTimeout(this.#lastWrite);
    this.#worker?.terminate();
    this.#worker = undefined;
    this.#dropAnswers();
  }

  #dropAnswers() {
    for (const answer of this.#waiting.values()) answer(undefined);
    this.#waiting.clear();
    this.#isStepping = false;
  }

  /** The browser asks before the tab closes or loads again. */
  #warn = (event: Event) => {
    if (this.#isUnkept) event.preventDefault();
  };

  #show(shown: Shown) {
    this.#shown = shown;
    this.#tell();
  }

  #tell() {
    for (const listener of this.#listeners) listener();
  }
}
