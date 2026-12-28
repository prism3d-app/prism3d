import type { BuildStep } from "../../build/build-step";
import type { StepTypes } from "../../design/step-types";
import { discardSaved, keepDraft } from "../../drafts/drafts";
import type { Engine } from "../../engine/engine";
import { STEP_TYPES } from "../../step-types";
import type { DesignWorker } from "../start-worker";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

export interface Given {
  readonly types?: StepTypes<BuildStep>;
  readonly start?: () => Promise<Engine>;
  readonly keep?: typeof keepDraft;
  readonly discard?: typeof discardSaved;
}

/** A worker without a thread. Messages are copied and arrive later, as real ones do. */
export class LocalWorker extends EventTarget implements DesignWorker {
  isEnded = false;
  readonly #side: WorkerSide;

  constructor({
    types = STEP_TYPES,
    start = () => Promise.reject(new Error("No engine")),
    keep = keepDraft,
    discard = discardSaved,
  }: Given = {}) {
    super();
    this.#side = new WorkerSide({
      types,
      start,
      keep,
      discard,
      send: (message) => this.#tell(message),
      onFault: () => undefined,
    });
  }

  postMessage(message: ToWorker) {
    // The fake browser has its own kind of file, which Bun cannot copy.
    const copy = message.type === "read" ? message : structuredClone(message);
    queueMicrotask(() => this.isEnded || this.#side.receive(copy));
  }

  terminate() {
    this.isEnded = true;
  }

  /** As the browser does when the script cannot load or breaks. */
  break() {
    this.dispatchEvent(new Event("error"));
  }

  #tell(message: FromWorker) {
    const data = message.type === "packed" ? message : structuredClone(message);
    queueMicrotask(() => this.isEnded || this.dispatchEvent(new MessageEvent("message", { data })));
  }
}
