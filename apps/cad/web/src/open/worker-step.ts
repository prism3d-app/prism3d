import { readStepExchange, type StepExchange } from "@prism3d/shared/cad/kernel";
import { digestOf } from "@prism3d/shared/cad/result";
import type { Design } from "../design/design";
import type { Engine, InspectedStep } from "../engine/engine";
import { stepDesign } from "../step/import-step";
import type { FromWorker, Keeping, StepRefused, ToWorker } from "./worker-messages";
import type { Given } from "./worker-view";

interface Options {
  readonly start: () => Promise<Engine>;
  readonly send: (message: FromWorker) => void;
  readonly onFault: (error: unknown) => void;
}

type Open = (design: Design, given: Given) => void;
type Inspect = Extract<ToWorker, { type: "inspect-step" }>;
type Restore = Extract<ToWorker, { type: "restore-step" }>;
type Prepared = ReturnType<typeof stepDesign> & { readonly engine: Engine };

function refusal({ status }: Exclude<InspectedStep, { status: "ready" }>): StepRefused {
  return status === "capacity" ? "too-large" : status === "invalid-solid" ? "damaged" : status;
}

/** The worker holds a candidate without starting a design session or writing a draft. */
export class WorkerStep {
  #inspected: Prepared | undefined;
  #closed = false;

  constructor(
    private readonly options: Options,
    private readonly open: Open,
  ) {}

  async inspect({ file, name }: Inspect) {
    const { send, onFault } = this.options;
    try {
      const read = await readStepExchange(file, {}, (exchange) => this.#inspect(exchange));
      if (this.#closed || read.status === "closed") return;
      if (read.status !== "ready") return send({ type: "step-refused", reason: refusal(read) });
      const seed = stepDesign(read.source, name, read.inspection);
      this.#inspected = { ...seed, engine: read.engine };
      // A replacement worker must never reopen a path on disk.
      send({
        type: "step-inspected",
        inspection: read.inspection,
        design: seed.design,
        source: new Blob([read.source]),
      });
    } catch (error) {
      if (this.#closed) return;
      onFault(error);
      send({ type: "step-refused", reason: "failed" });
    }
  }

  async #inspect(exchange: StepExchange) {
    if (this.#closed) return { status: "closed" } as const;
    const engine = await this.options.start();
    if (this.#closed) return { status: "closed" } as const;
    const inspected = engine.inspectStep(exchange);
    return inspected.status === "ready" ? { ...inspected, source: exchange.source, engine } : inspected;
  }

  accept(place: Keeping["place"]) {
    const inspected = this.#inspected;
    if (this.#closed || !inspected) return;
    this.#inspected = undefined;
    this.open(inspected.design, { ...inspected, place, isChanged: true });
  }

  async restore(message: Restore) {
    const { send, onFault } = this.options;
    try {
      const read = await readStepExchange(message.file, {}, ({ source }) => ({ status: "ready" as const, source }));
      if (this.#closed) return;
      if (read.status !== "ready") {
        return send({ type: "refused", reason: read.status === "capacity" ? "too-large" : "damaged" });
      }
      const files = new Map([[digestOf(read.source), read.source]]);
      this.open(message.design, { ...message, files });
    } catch (error) {
      if (this.#closed) return;
      onFault(error);
      send({ type: "refused", reason: "failed" });
    }
  }

  close() {
    this.#closed = true;
    this.#inspected = undefined;
  }
}
