import { toolpathAnswer } from "../toolpath/result";

export type ModelWorker = Pick<Worker, "postMessage" | "addEventListener" | "terminate">;

export const startModelWorker = () =>
  new Worker(new URL("./model.worker.ts", import.meta.url), { type: "module", name: "slicer" });

export const startToolpathWorker = () =>
  new Worker(new URL("../toolpath/toolpath.worker.ts", import.meta.url), { type: "module", name: "slicer-toolpath" });

export function listenForFailure(worker: ModelWorker, failed: () => void) {
  worker.addEventListener("error", failed);
  worker.addEventListener("messageerror", failed);
}

export function readToolpath(
  worker: ModelWorker,
  file: Blob,
  show: (result: ReturnType<typeof toolpathAnswer>) => void,
) {
  worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => show(toolpathAnswer(data)));
  worker.postMessage(file);
}
