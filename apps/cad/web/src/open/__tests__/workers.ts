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
    const copy = copyToWorker(message);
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
    if (message.type === "shown" && message.sources) {
      const { sources, ...rest } = message;
      const data = { ...structuredClone(rest), sources: new Map(sources) };
      return this.#deliver(data);
    }
    const hasFile = ["packed", "exported", "step-inspected"].includes(message.type);
    this.#deliver(hasFile ? message : structuredClone(message));
  }

  #deliver(data: FromWorker) {
    queueMicrotask(() => this.isEnded || this.dispatchEvent(new MessageEvent("message", { data })));
  }
}

function copyToWorker(message: ToWorker): ToWorker {
  switch (message.type) {
    case "read": {
      const { file, sources, ...rest } = message;
      return { ...structuredClone(rest), file, sources: sources && new Map(sources) };
    }
    case "open": {
      const { sources, ...rest } = message;
      return { ...structuredClone(rest), sources: sources && new Map(sources) };
    }
    case "inspect-step":
    case "restore-step": {
      const { file, ...rest } = message;
      return { ...structuredClone(rest), file };
    }
    default:
      return structuredClone(message);
  }
}
