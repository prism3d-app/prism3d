import type { OpenSession } from "@prism3d/shared/runtime";
import type { ToolpathResult } from "../toolpath/format";
import { toolpathAnswer } from "../toolpath/result";
import { type DocumentCommand, type DocumentSnapshot, EditorDocument, type EditorPlateId } from "./editor-document";
import { isTextToolpath } from "./kinds";
import { type LibraryError, type LibraryModel, readLibraryModel, sameLibraryAccess } from "./library";
import { PlatePlans } from "./plate-plans";
import { type PreparedPlate, preparedAnswer } from "./prepared-plate";
import { usablePreview } from "./preview";
import type { FromWorker, Item, Notice, Opened, ToWorker } from "./worker-side";

export type ModelWorker = Pick<Worker, "postMessage" | "addEventListener" | "terminate">;
const startWorker = (): ModelWorker =>
  new Worker(new URL("./model.worker.ts", import.meta.url), { type: "module", name: "slicer" });
const startToolpath = (): ModelWorker =>
  new Worker(new URL("../toolpath/toolpath.worker.ts", import.meta.url), { type: "module", name: "slicer-toolpath" });
type Page = Exclude<FromWorker, { type: "opened" }>;
export type OpenResult = Opened | ToolpathResult | { readonly status: LibraryError };
export type Source = Blob | LibraryModel;
const isLibrary = (source: Source): source is LibraryModel => "saved" in source;

/** Private, in-process state, not the Library's editable 3MF format. */
export interface EditableSnapshot {
  readonly name: string;
  readonly source: Source;
  readonly file: Blob;
  readonly document: DocumentSnapshot;
}

export class OpenModel implements OpenSession {
  readonly address = "/workspace/slicer";
  readonly plans: PlatePlans;
  readonly #document = new EditorDocument(
    () => this.#readable() !== undefined,
    () => this.#changed(),
  );
  readonly #listeners = new Set<() => void>();
  readonly #waiting = new Map<number, (answer?: Page) => void>();
  #worker: ModelWorker | undefined;
  #file: Blob | undefined;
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
    snapshot?: EditableSnapshot,
  ) {
    this.plans = new PlatePlans(this.library?.saved, this.#document, async (editorPlate, plan) => {
      const plate = this.#document.read(editorPlate)?.sourceNumber;
      if (plate == null) return "geometry";
      const reply = await this.#request({ type: "snapshot", id: ++this.#next, plate, editorPlate, plan });
      return reply?.type === "snapshot" ? reply.result : undefined;
    });
    const worker = start ?? (this.toolpath ? startToolpath : startWorker);
    if (snapshot) {
      if (this.library && !sameLibraryAccess(this.library)) this.#show({ status: "library-access" });
      else this.#start(snapshot.file, worker, kernelBase, structuredClone(snapshot.document));
    } else if (isLibrary(source)) {
      this.#shown = { status: "opening", receiving: true };
      void this.#receive(source, worker, kernelBase);
    } else this.#start(source, worker, kernelBase);
  }

  get library() {
    return isLibrary(this.source) ? this.source : undefined;
  }
  get deviceFile() {
    return this.source instanceof File ? this.source : undefined;
  }

  get toolpath() {
    return isTextToolpath(this.name);
  }
  get deviceToolpath() {
    return this.toolpath && !this.library;
  }

  async #receive(source: LibraryModel, start: () => ModelWorker, kernelBase: string | undefined) {
    const file = await readLibraryModel(source, this.#read.signal);
    if (this.#read.signal.aborted) return;
    if (!sameLibraryAccess(source)) return this.#show({ status: "library-access" });
    if (file === "too-large") return this.#show({ status: file });
    if (file === "toolpath-large") return this.#show({ status: file });
    if (typeof file === "string") return this.#show({ status: file });
    this.#shown = { status: "opening" };
    this.#changed();
    if (!this.#read.signal.aborted) this.#start(file, start, kernelBase);
  }

  #start(file: Blob, start: () => ModelWorker, kernelBase: string | undefined, snapshot?: DocumentSnapshot) {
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
      } else this.#startModel(worker, file, kernelBase, snapshot);
    } catch (error) {
      this.#show({ status: error instanceof RangeError ? "capacity" : "failed" });
    }
  }

  #startModel(worker: ModelWorker, file: Blob, kernelBase: string | undefined, snapshot?: DocumentSnapshot) {
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (worker !== this.#worker) return;
      if (data.type === "opened") {
        if (data.result.status === "ready") {
          this.#file = file;
          this.#document.open(data.result.plates, snapshot);
        }
        return this.#show(data.result);
      }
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

  get plates() {
    return this.#document.view(this.#readable()?.plates ?? []);
  }

  command(command: DocumentCommand) {
    return this.#document.command(command);
  }

  editableSnapshot(): EditableSnapshot | undefined {
    if (!this.#readable() || !this.#file) return;
    return { name: this.name, source: this.source, file: this.#file, document: this.#document.snapshot() };
  }

  onPlateInvalidated(invalidate: (plate: EditorPlateId) => void) {
    this.#document.invalidateServer = invalidate;
  }

  async items(id: EditorPlateId, offset: number): Promise<readonly Item[] | undefined> {
    const selected = this.#document.read(id);
    if (!selected) return undefined;
    const plate = selected.sourceNumber;
    if (plate === null) return [];
    const answer = await this.#request({ type: "items", id: ++this.#next, plate, offset });
    return answer?.type === "items" ? answer.rows : undefined;
  }

  async warnings(offset: number): Promise<readonly Notice[] | undefined> {
    const answer = await this.#request({ type: "warnings", id: ++this.#next, offset });
    return answer?.type === "warnings" ? answer.rows : undefined;
  }

  async preview(id: EditorPlateId) {
    const selected = this.#document.read(id);
    if (!selected) return;
    const plate = selected.sourceNumber;
    const answer = await this.#request({ type: "preview", id: ++this.#next, plate });
    return answer?.type === "preview" ? { ...answer, result: usablePreview(answer.result) } : undefined;
  }

  #readable() {
    const { shown, library } = this;
    return shown.status === "ready" && (!library || sameLibraryAccess(library)) ? shown : undefined;
  }

  async preparePlate(id: EditorPlateId): Promise<PreparedPlate | undefined> {
    if (!this.#readable()) return undefined;
    const plate = this.#document.read(id)?.sourceNumber;
    const revision = this.#document.untilEdited(id);
    if (plate == null) return { status: "unavailable" };
    // The native uploader cannot express a local plan. Never substitute the unedited original.
    if (this.plans.changed(id)) return { status: "unsupported" };
    const answer = await this.#request({ type: "prepare-plate", id: ++this.#next, plate });
    if (!this.#readable()) return undefined;
    if (revision?.aborted) return { status: "unsupported" };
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
    this.#document.close();
    this.#file = undefined;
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
