import type { StepInspection } from "../step/inspection";
import type { DesignSource } from "./origin";
import type { FromWorker, StepRefused } from "./worker-messages";

/** The inspected source replaces the picker file before it can be used in a recoverable design. */
export class StepOpening {
  readonly #result = Promise.withResolvers<StepInspection | StepRefused | undefined>();
  readonly result = this.#result.promise;
  #ready = false;

  constructor(public source: DesignSource) {}

  receive(message: Extract<FromWorker, { type: "step-inspected" }>) {
    if (!("stepFile" in this.source)) return false;
    this.source = { ...this.source, stepFile: message.source };
    this.#ready = true;
    this.#result.resolve(message.inspection);
    return true;
  }

  accept() {
    if (!this.#ready) return false;
    this.#ready = false;
    return true;
  }

  finish(reason?: StepRefused) {
    this.#ready = false;
    this.#result.resolve(reason);
  }
}
