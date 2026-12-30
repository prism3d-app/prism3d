import { toolpathAnswer } from "./result";

export type PreviewResult = ReturnType<typeof toolpathAnswer>;
type PreviewRequest = Blob | { readonly kind: "server-orca-u1"; readonly file: Blob };

export function parsePreview(request: PreviewRequest, signal: AbortSignal): Promise<PreviewResult> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ status: "failed" });
    let worker: Worker;
    try {
      worker = new Worker(new URL("./toolpath.worker.ts", import.meta.url), {
        type: "module",
        name: "slice-preview",
      });
    } catch {
      return resolve({ status: "failed" });
    }
    function finish(result: PreviewResult) {
      worker.terminate();
      signal.removeEventListener("abort", failed);
      resolve(result);
    }
    const failed = () => finish({ status: "failed" });
    signal.addEventListener("abort", failed, { once: true });
    worker.addEventListener("error", failed);
    worker.addEventListener("messageerror", failed);
    worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => finish(toolpathAnswer(data)), {
      once: true,
    });
    try {
      worker.postMessage(request);
    } catch {
      failed();
    }
  });
}
