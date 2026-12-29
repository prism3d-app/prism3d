import type { BrowserRuntime, Resource } from "@prism3d/shared/runtime";
import type { ToolpathResult } from "../toolpath/format";
import { toolpathAnswer } from "../toolpath/result";
import { type JobAddress, previewFile } from "./api";
import type { Job, Profile } from "./wire";

type PreviewResult = ToolpathResult | { readonly status: "failed" };

/** Drop the private download and its query as soon as the worker has a bounded copy. */
function readPreviewFile(
  runtime: BrowserRuntime,
  resource: Resource<Blob | "unavailable" | "toolpath-large">,
  signal: AbortSignal,
) {
  return new Promise<Blob | "unavailable" | "toolpath-large">((resolve) => {
    if (signal.aborted) return resolve("unavailable");
    const abort = () => finish("unavailable");
    function finish(value: Blob | "unavailable" | "toolpath-large") {
      signal.removeEventListener("abort", abort);
      queueMicrotask(() => watch.unsubscribe());
      resolve(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    const watch = runtime.watch(resource, (value) => {
      if (value.status === "ready") finish(value.data);
      else if (value.status !== "loading") finish("unavailable");
    });
  });
}

function parsePreview(file: Blob, signal: AbortSignal, stockOrca: boolean): Promise<PreviewResult> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ status: "failed" });
    let worker: Worker;
    try {
      worker = new Worker(new URL("../toolpath/toolpath.worker.ts", import.meta.url), {
        type: "module",
        name: "server-slice-preview",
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
      worker.postMessage(stockOrca ? { kind: "server-orca-u1", file } : file);
    } catch {
      failed();
    }
  });
}

function stockProjection(job: Job, profile: Profile) {
  return job.server === profile.server && job.version === profile.version && profile.preview === "orca_u1_deposition";
}

function readOrRefuse(file: Blob | "unavailable" | "toolpath-large", signal: AbortSignal, stockOrca: boolean) {
  if (typeof file !== "string") return parsePreview(file, signal, stockOrca);
  const result: PreviewResult = { status: file === "unavailable" ? "failed" : file };
  return result;
}

export class ServerPreview {
  #read: AbortController | undefined;
  result: { readonly status: "opening" } | PreviewResult | undefined;

  constructor(
    private readonly runtime: BrowserRuntime,
    private readonly changed: () => void,
  ) {}

  async open(address: JobAddress, job: Job, profile: Profile) {
    if (job.state.status !== "sliced" || job.state.result.format !== "gcode") return;
    this.#read?.abort();
    const read = new AbortController();
    this.#read = read;
    this.result = { status: "opening" };
    const session = this.runtime.session;
    this.changed();
    const file = await readPreviewFile(this.runtime, previewFile(address, job.state.result), read.signal);
    const preview = await readOrRefuse(file, read.signal, stockProjection(job, profile));
    if (this.#read !== read || this.runtime.session !== session) return;
    this.#read = undefined;
    this.result = preview;
    this.changed();
  }

  close() {
    this.#read?.abort();
    this.#read = undefined;
    this.result = undefined;
    this.changed();
  }
}
