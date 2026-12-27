import type { OpenSession } from "@prism3d/shared/runtime";
import type { Command, Snapshot } from "./contract";

/** The handle a CAD app would lend to its elements. Only the worker changes the model. */
export class DesignSession implements OpenSession {
  readonly name = "Spool holder";
  readonly address = "/stand-in";
  readonly #worker = new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module" });
  readonly #listeners = new Set<() => void>();
  #closed = false;
  snapshot: Snapshot | undefined;

  constructor() {
    this.#worker.addEventListener("message", ({ data }: MessageEvent<Snapshot>) => this.receive(data));
  }

  get state() {
    return this.snapshot?.state ?? "open";
  }

  send(command: Command) {
    this.#worker.postMessage(command);
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** A result can already be on its way when the session closes. The test sends one here. */
  receive(snapshot: Snapshot) {
    if (this.#closed) return;
    this.snapshot = snapshot;
    for (const listener of this.#listeners) listener();
  }

  close() {
    this.#closed = true;
    this.#worker.terminate();
    this.snapshot = undefined;
    for (const listener of this.#listeners) listener();
    this.#listeners.clear();
  }
}
