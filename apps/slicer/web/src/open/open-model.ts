import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime, OpenSession, OpenWork } from "@prism3d/shared/runtime";
import type { ToolpathResult } from "../toolpath/format";
import { toolpathAnswer } from "../toolpath/result";
import { isTextToolpath } from "./kinds";
import { type LibraryError, type LibraryModel, readLibraryModel, sameLibraryAccess } from "./library";
import { PlatePlans } from "./plate-plans";
import { type PreparedPlate, preparedAnswer } from "./prepared-plate";
import { usablePreview } from "./preview";
import type { FromWorker, Item, Notice, Opened, ToWorker } from "./worker-side";

type ModelWorker = Pick<Worker, "postMessage" | "addEventListener" | "terminate">;
const startWorker = (): ModelWorker =>
  new Worker(new URL("./model.worker.ts", import.meta.url), { type: "module", name: "slicer" });
const startToolpath = (): ModelWorker =>
  new Worker(new URL("../toolpath/toolpath.worker.ts", import.meta.url), { type: "module", name: "slicer-toolpath" });
type Page = Exclude<FromWorker, { type: "opened" }>;
export type OpenResult = Opened | ToolpathResult | { readonly status: LibraryError };
type Source = Blob | LibraryModel;
const isLibrary = (source: Source): source is LibraryModel => "saved" in source;

/** The runtime owns the session, including while it is reading. The page can leave a ready session running. */
export class ModelReader {
  constructor(
    private readonly work: OpenWork,
    private readonly kernelBase?: string,
  ) {}

  get current() {
    return this.work.find((session): session is OpenModel => session instanceof OpenModel);
  }

  open(name: string, file: Source, start?: () => ModelWorker) {
    this.cancel();
    const session = new OpenModel(name, file, start, this.kernelBase);
    this.work.hold(session);
    return session;
  }

  openLibrary(runtime: BrowserRuntime, saved: SavedRevision) {
    return this.open(saved.fileName, { saved: Object.freeze({ ...saved }), runtime, session: runtime.session });
  }

  cancel() {
    const session = this.current;
    if (session) this.work.close(session);
  }

  leave() {
    const session = this.current;
    if (session && !session.ready) this.work.close(session);
  }
}

export class OpenModel implements OpenSession {
  readonly address = "/workspace/slicer";
  readonly plans: PlatePlans;
  readonly #listeners = new Set<() => void>();
  readonly #waiting = new Map<number, (answer?: Page) => void>();
  #worker: ModelWorker | undefined;
  #next = 0;
  readonly #read = new AbortController();
  #shown: OpenResult | { readonly status: "opening"; readonly receiving?: true } | { readonly status: "closed" } = {
    status: "opening",
  };
  #settle: (result: OpenResult | undefined) => void = () => {};
  readonly opened = new Promise<OpenResult | undefined>((resolve) => {
    this.#settle = resolve;
  });

  constructor(
    readonly name: string,
    readonly source: Source,
    start?: () => ModelWorker,
    kernelBase?: string,
  ) {
    this.plans = new PlatePlans(
      this.library?.saved,
      (plate) =>
        this.#shown.status === "ready" &&
        this.#shown.plates.some((p) => p.number === plate) &&
        (!this.library || sameLibraryAccess(this.library)),
      async (plate, plan) => {
        const reply = await this.#request({ type: "snapshot", id: ++this.#next, plate, plan });
        return reply?.type === "snapshot" ? reply.result : undefined;
      },
    );
    if (isLibrary(source)) {
      this.#shown = { status: "opening", receiving: true };
      void this.#receive(source, start ?? (this.toolpath ? startToolpath : startWorker), kernelBase);
    } else this.#start(source, start ?? startWorker, kernelBase);
  }

  get library() {
    return isLibrary(this.source) ? this.source : undefined;
  }

  get deviceFile() {
    return this.source instanceof File ? this.source : undefined;
  }

  get toolpath() {
    const saved = this.library?.saved;
    return saved !== undefined && isTextToolpath(saved.fileName);
  }

  async #receive(source: LibraryModel, start: () => ModelWorker, kernelBase: string | undefined) {
    const file = await readLibraryModel(source, this.#read.signal);
    if (this.#read.signal.aborted) return;
    if (!sameLibraryAccess(source)) return this.#show({ status: "library-access" });
    if (typeof file === "string") {
      if (file === "too-large") this.#show({ status: file });
      else if (file === "toolpath-large") this.#show({ status: file });
      else this.#show({ status: file });
      return;
    }
    this.#shown = { status: "opening" };
    this.#changed();
    if (!this.#read.signal.aborted) this.#start(file, start, kernelBase);
  }

  #start(file: Blob, start: () => ModelWorker, kernelBase: string | undefined) {
    try {
      const worker = start();
      this.#worker = worker;
      const failed = () => {
        if (worker === this.#worker) this.#show({ status: "failed" });
      };
      worker.addEventListener("error", failed);
      worker.addEventListener("messageerror", failed);
      if (this.toolpath) {
        worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
          if (worker === this.#worker) this.#show(toolpathAnswer(data));
        });
        worker.postMessage(file);
      } else this.#startModel(worker, file, kernelBase);
    } catch (error) {
      this.#show({ status: error instanceof RangeError ? "capacity" : "failed" });
    }
  }

  #startModel(worker: ModelWorker, file: Blob, kernelBase: string | undefined) {
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (worker !== this.#worker) return;
      if (data.type === "opened") return this.#show(data.result);
      this.#waiting.get(data.id)?.(data);
      this.#waiting.delete(data.id);
    });
    worker.postMessage({ type: "open", name: this.name, file, ...(kernelBase && { kernelBase }) } satisfies ToWorker);
  }

  get shown() {
    return this.#shown;
  }

  get ready() {
    return this.shown.status === "ready" || this.shown.status === "toolpath";
  }

  get state() {
    return this.ready || this.shown.status === "opening" ? "open" : "stopped";
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async items(plate: number, offset: number): Promise<readonly Item[] | undefined> {
    const answer = await this.#request({ type: "items", id: ++this.#next, plate, offset });
    return answer?.type === "items" ? answer.rows : undefined;
  }

  async warnings(offset: number): Promise<readonly Notice[] | undefined> {
    const answer = await this.#request({ type: "warnings", id: ++this.#next, offset });
    return answer?.type === "warnings" ? answer.rows : undefined;
  }

  async preview(plate: number) {
    const answer = await this.#request({ type: "preview", id: ++this.#next, plate });
    return answer?.type === "preview" ? { ...answer, result: usablePreview(answer.result) } : undefined;
  }

  async preparePlate(plate: number): Promise<PreparedPlate | undefined> {
    const library = this.library;
    if (library && !sameLibraryAccess(library)) return undefined;
    // The native uploader cannot express a local plan. Never substitute the unedited original.
    if (this.plans.changed(plate)) return { status: "unsupported" };
    const answer = await this.#request({ type: "prepare-plate", id: ++this.#next, plate });
    if (this.shown.status !== "ready" || (library && !sameLibraryAccess(library))) return undefined;
    if (this.plans.changed(plate)) return { status: "unsupported" };
    return answer?.type === "prepare-plate" ? preparedAnswer(answer.result) : undefined;
  }

  #request(message: Exclude<ToWorker, { type: "open" }>) {
    if (!this.#worker || this.shown.status !== "ready") return undefined;
    const worker = this.#worker;
    return new Promise<Page | undefined>((resolve) => {
      this.#waiting.set(message.id, resolve);
      try {
        worker.postMessage(message);
      } catch (error) {
        this.#show({ status: error instanceof RangeError ? "capacity" : "failed" });
      }
    });
  }

  #show(result: OpenResult) {
    const library = this.library;
    this.#shown = library && !sameLibraryAccess(library) ? { status: "library-access" } : result;
    this.#settle(this.#shown);
    if (this.#shown.status !== "ready") this.#stop();
    this.#changed();
  }

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  #stop() {
    this.plans.close();
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const resolve of this.#waiting.values()) resolve();
    this.#waiting.clear();
  }

  close() {
    this.#read.abort();
    this.#shown = { status: "closed" };
    this.#listeners.clear();
    this.#settle(undefined);
    this.#stop();
  }
}
