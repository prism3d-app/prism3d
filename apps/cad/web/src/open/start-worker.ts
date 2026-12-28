/** The part of a worker that an open design uses. */
export type DesignWorker = Pick<Worker, "postMessage" | "terminate" | "addEventListener">;

export const startWorker = (): DesignWorker =>
  new Worker(new URL("./design.worker.ts", import.meta.url), { type: "module", name: "cad" });
