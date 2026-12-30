import type { OpenSession } from "@prism3d/shared/runtime";
import type { ToolpathResult } from "../toolpath/format";
import { capturedSnapshot, type EditableSnapshot, rememberSnapshot, type Source } from "./editable-snapshot";
import { type DocumentCommand, type DocumentSnapshot, EditorDocument, type EditorPlateId } from "./editor-document";
import { isTextToolpath } from "./kinds";
import {
  isLibrarySource,
  type LibraryError,
  type LibraryModel,
  readLibraryModel,
  sameLibraryAccess,
  watchLibraryAccess,
} from "./library";
import { ModelRequests } from "./model-requests";
import { PlatePlans } from "./plate-plans";
import { type PreparedPlate, preparedAnswer } from "./prepared-plate";
import { usablePreview } from "./preview";
import { listenForFailure, type ModelWorker, readToolpath, startModelWorker, startToolpathWorker } from "./worker-port";
import type { FromWorker, Item, Notice, Opened, ToWorker } from "./worker-side";

export type OpenResult = Opened | ToolpathResult | { readonly status: LibraryError };

export class OpenModel implements OpenSession {
  readonly address = "/workspace/slicer";
  readonly plans: PlatePlans;
  readonly #document = new EditorDocument(
    () => this.#readable() !== undefined,
    () => this.#changed(),
  );
  readonly #listeners = new Set<() => void>();
  readonly #requests = new ModelRequests(
    () => (this.#readable() ? this.#worker : undefined),
    (error) => this.#show({ status: error instanceof RangeError ? "capacity" : "failed" }),
  );
  #worker: ModelWorker | undefined;
  #file: Blob | undefined;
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
    this.plans = new PlatePlans(this.library?.saved, this.#document, async (editorPlate, plan, signal) => {
      const plate = this.#document.read(editorPlate)?.sourceNumber;
      if (plate == null) return "geometry";
      const reply = await this.#requests.prepare({ type: "snapshot", plate, editorPlate, plan }, signal);
      return reply?.type === "snapshot" ? reply.result : undefined;
    });
    const worker = start ?? (this.toolpath ? startToolpathWorker : startModelWorker);
    const library = this.library;
    if (library) watchLibraryAccess(library, this.#read.signal, () => this.#show({ status: "library-access" }));
    if (snapshot) this.#resume(snapshot, worker, kernelBase);
    else if (isLibrarySource(source)) {
      this.#shown = { status: "opening", receiving: true };
      void this.#receive(source, worker, kernelBase);
    } else this.#start(source, worker, kernelBase);
  }

  #resume(snapshot: EditableSnapshot, start: () => ModelWorker, kernelBase: string | undefined) {
    const captured = capturedSnapshot(snapshot);
    if (captured.source !== this.source || captured.name !== this.name) throw new TypeError("Invalid Slicer snapshot");
    const library = this.library;
    if (library && !sameLibraryAccess(library)) this.#show({ status: "library-access" });
    else this.#start(captured.file, start, kernelBase, structuredClone(captured.document));
  }

  get library() {
    return isLibrarySource(this.source) ? this.source : undefined;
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
      listenForFailure(worker, () => {
        if (worker === this.#worker) this.#show({ status: "failed" });
      });
      if (this.toolpath) {
        readToolpath(worker, file, (result) => {
          if (worker === this.#worker) this.#show(result);
        });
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
      this.#requests.receive(data);
    });
    worker.postMessage({ type: "open", name: this.name, file, ...(kernelBase && { kernelBase }) } satisfies ToWorker);
  }

  get shown() {
    return this.#shown;
  }
  get ready() {
    return this.shown.status === "ready" || this.shown.status === "toolpath";
  }
  get signal() {
    return this.#read.signal;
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
    return rememberSnapshot({
      name: this.name,
      source: this.source,
      file: this.#file,
      document: this.#document.snapshot(),
    });
  }

  onPlateInvalidated(invalidate: (plate: EditorPlateId) => void) {
    this.#document.invalidateServer = invalidate;
  }

  async items(id: EditorPlateId, offset: number): Promise<readonly Item[] | undefined> {
    const selected = this.#document.read(id);
    if (!selected) return undefined;
    const plate = selected.sourceNumber;
    if (plate === null) return [];
    const answer = await this.#requests.page({ type: "items", plate, offset });
    return answer?.type === "items" ? answer.rows : undefined;
  }

  async warnings(offset: number): Promise<readonly Notice[] | undefined> {
    const answer = await this.#requests.page({ type: "warnings", offset });
    return answer?.type === "warnings" ? answer.rows : undefined;
  }

  async preview(id: EditorPlateId) {
    const selected = this.#document.read(id);
    if (!selected) return;
    const plate = selected.sourceNumber;
    const answer = await this.#requests.page({ type: "preview", plate });
    return answer?.type === "preview" ? { ...answer, result: usablePreview(answer.result) } : undefined;
  }

  #readable() {
    const { shown, library } = this;
    return shown.status === "ready" && (!library || sameLibraryAccess(library)) ? shown : undefined;
  }

  async preparePlate(id: EditorPlateId, cancel?: AbortSignal): Promise<PreparedPlate | undefined> {
    if (!this.#readable()) return undefined;
    const plate = this.#document.read(id)?.sourceNumber;
    const revision = this.#document.untilEdited(id);
    if (plate == null || !revision) return { status: "unavailable" };
    // The native uploader cannot express a local plan. Never substitute the unedited original.
    if (this.plans.changed(id)) return { status: "unsupported" };
    const answer = await this.#requests.prepare({ type: "prepare-plate", plate }, revision, cancel);
    if (!this.#readable() || cancel?.aborted) return undefined;
    if (revision.aborted) return { status: "unsupported" };
    return answer?.type === "prepare-plate" ? preparedAnswer(answer.result) : undefined;
  }

  #show(result: OpenResult) {
    const library = this.library;
    this.#shown = library && !sameLibraryAccess(library) ? { status: "library-access" } : result;
    this.#settle(this.#shown);
    if (!this.ready) this.#read.abort();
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
    this.#requests.stopped();
  }

  close() {
    this.#read.abort();
    this.#shown = { status: "closed" };
    this.#listeners.clear();
    this.#settle(undefined);
    this.#stop();
  }
}
