import type { OpenSession } from "@prism3d/shared/runtime";
import { type Design, EMPTY_DESIGN } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { SavedDesign } from "./saved-design";
import type { FromWorker, Refused, Shown, ToWorker } from "./worker-side";

export const CAD_ADDRESS = "/workspace/cad";

/** The part of a worker that is used here. */
export type DesignWorker = Pick<Worker, "postMessage" | "terminate" | "addEventListener">;

const startWorker = (): DesignWorker =>
  new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module", name: "cad" });

type Answer = Outcome<readonly string[]>;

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
  #settle: (refused: Refused | undefined) => void = () => undefined;
  /** Settles once there is a design to show, with why there is not when the file cannot be opened. */
  readonly opened = new Promise<Refused | undefined>((resolve) => {
    this.#settle = resolve;
  });

  /** `source` is the design to start with, or a `.cad` file to read it from. `saved` is where in Library that file is. */
  constructor(
    readonly name: string,
    private readonly source: Design | Blob,
    readonly saved?: SavedDesign,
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
    this.#open(source);
  }

  get isFromFile() {
    return this.source instanceof Blob;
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
    this.#send({ type: "run", id, command, seen: this.#shown.state.number });
    return new Promise<Answer | undefined>((resolve) => this.#waiting.set(id, resolve));
  }

  undo() {
    this.#send({ type: "undo" });
  }

  redo() {
    this.#send({ type: "redo" });
  }

  /** Try again after the engine stopped. When the worker itself is gone, another one opens the design as it was. */
  retry() {
    if (this.#isClosed) return;
    if (this.#worker) return this.#send({ type: "retry" });
    this.#show({ ...this.#shown, canUndo: false, canRedo: false, isBuilding: true, stopped: undefined });
    this.#open(this.#shown.unavailable ? this.source : this.#shown.state.design);
  }

  close() {
    this.#isClosed = true;
    this.#listeners.clear();
    this.#end();
  }

  #open(source: Design | Blob) {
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
    this.#send(source instanceof Blob ? { type: "read", file: source } : { type: "open", design: source });
  }

  #send(message: ToWorker) {
    this.#worker?.postMessage(message);
  }

  #receive(message: FromWorker) {
    if (message.type === "shown") {
      this.#show(message.shown);
      return this.#settle(undefined);
    }
    if (message.type === "refused") return this.#fail(message.reason);
    this.#waiting.get(message.id)?.(message.outcome);
    this.#waiting.delete(message.id);
  }

  /** Before it has opened, that says why. After that, the design can be tried again. */
  #fail(reason: Refused) {
    this.#end();
    this.#show({ ...this.#shown, isBuilding: false, stopped: "fault" });
    this.#settle(reason);
  }

  #end() {
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const answer of this.#waiting.values()) answer(undefined);
    this.#waiting.clear();
  }

  #show(shown: Shown) {
    this.#shown = shown;
    for (const listener of this.#listeners) listener();
  }
}
