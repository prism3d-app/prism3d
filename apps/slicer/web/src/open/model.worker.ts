import { type ToWorker, WorkerSide } from "./worker-side";

const side = new WorkerSide((message, transfer = []) => self.postMessage(message, { transfer }));
self.addEventListener("message", ({ data }: MessageEvent<ToWorker>) => {
  void side.receive(data).catch((error: unknown) => {
    self.postMessage({ type: "opened", result: { status: error instanceof RangeError ? "capacity" : "failed" } });
  });
});
