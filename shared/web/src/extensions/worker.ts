import type { BrowserRuntime } from "../runtime/runtime";
import type { ExtensionManifest } from "./manifest";
import { type Execution, type Invocation, MAX_IO_BYTES, MAX_MODULE_BYTES, reply } from "./messages";

// One short, serial job per worker. Include compilation and startup in the wall-time limit.
const MAX_RUNTIME_MS = 5000;

export interface ExtensionJob {
  readonly runtime: BrowserRuntime;
  readonly cancel: AbortSignal;
  readonly access: AbortSignal;
  readonly input: Uint8Array;
  readonly timeoutMs: number;
}

type Outcome = Execution | { readonly status: "cancelled" | "access-lost" | "timeout" | "failed" };

function run(request: Invocation, lifetime: AbortSignal, job: ExtensionJob): Promise<Outcome> {
  const worker = new Worker(new URL("./extension.worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve) => {
    const deadline = performance.now() + job.timeoutMs;
    const timer = setTimeout(() => finish({ status: "timeout" }), job.timeoutMs);
    const lost = () => finish({ status: "access-lost" });
    const cancel = () => finish({ status: "cancelled" });
    const failed = () => finish({ status: "failed" });
    const receive = ({ data }: MessageEvent<unknown>) => {
      if (performance.now() >= deadline) return finish({ status: "timeout" });
      finish(reply(data, request.id));
    };
    function finish(outcome: Outcome) {
      clearTimeout(timer);
      lifetime.removeEventListener("abort", lost);
      job.access.removeEventListener("abort", lost);
      job.cancel.removeEventListener("abort", cancel);
      worker.removeEventListener("message", receive);
      worker.removeEventListener("error", failed);
      worker.removeEventListener("messageerror", failed);
      worker.terminate();
      resolve(outcome);
    }
    lifetime.addEventListener("abort", lost);
    job.access.addEventListener("abort", lost);
    job.cancel.addEventListener("abort", cancel);
    worker.addEventListener("message", receive);
    worker.addEventListener("error", failed);
    worker.addEventListener("messageerror", failed);
    try {
      worker.postMessage(request, [request.input]);
    } catch {
      failed();
    }
  });
}

function withinLimits(job: ExtensionJob, module: Blob) {
  return (
    job.input instanceof Uint8Array &&
    job.input.byteLength > 0 &&
    job.input.byteLength <= MAX_IO_BYTES &&
    module.size <= MAX_MODULE_BYTES &&
    Number.isSafeInteger(job.timeoutMs) &&
    job.timeoutMs > 0 &&
    job.timeoutMs <= MAX_RUNTIME_MS
  );
}

export async function invoke(
  manifest: ExtensionManifest,
  module: Blob,
  lifetime: AbortSignal,
  job: ExtensionJob,
): Promise<Outcome> {
  if (lifetime.aborted || job.access.aborted) return { status: "access-lost" };
  if (job.cancel.aborted) return { status: "cancelled" };
  if (!withinLimits(job, module)) return { status: "limit" };
  const { runtime, permissions } = manifest;
  if (runtime !== "serial-v1" || !permissions.includes("input") || !permissions.includes("output")) {
    return { status: "refused" };
  }
  try {
    // Copy only the chosen view; transferring the model's backing buffer would detach unrelated work.
    const input = new Uint8Array(job.input).buffer;
    return await run({ id: crypto.randomUUID(), input, module }, lifetime, job);
  } catch {
    return { status: "failed" };
  }
}
