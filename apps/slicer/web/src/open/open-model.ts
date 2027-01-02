import type { OpenSession } from "@prism3d/shared/runtime";
import type { ValidationVolume } from "../physical-target/reference-volume";
import type { ToolpathResult } from "../toolpath/format";
import { saveEditable } from "./editable-save";
import {
  bindRecoveredSession,
  capturedSnapshot,
  captureEditorSnapshot,
  type EditableSnapshot,
  openEditableDocument,
  prepareReopen,
  type Resume,
  type Source,
} from "./editable-snapshot";
import { type DocumentCommand, EditorDocument, type EditorPlateId } from "./editor-document";
import { isTextToolpath } from "./kinds";
import {
  isLibrarySource,
  type LibraryError,
  type LibraryModel,
  readLibraryModel,
  sameLibraryAccess,
  watchLibraryAccess,
} from "./library";
import { canEditLibrary, libraryEditing } from "./library-editing";
import { ModelPlates } from "./model-plates";
import { ModelRequests } from "./model-requests";
import { PlatePlans } from "./plate-plans";
import { listenForFailure, type ModelWorker, readToolpath, startModelWorker, startToolpathWorker } from "./worker-port";
import type { FromWorker, Notice, Opened, ToWorker } from "./worker-side";

export type OpenResult = Opened | ToolpathResult | { readonly status: LibraryError };
export class OpenModel implements OpenSession {
  readonly address = "/workspace/slicer";
  readonly plans: PlatePlans;
  readonly parts: ModelPlates;
  readonly #document = new EditorDocument(
    () => this.#readable() !== undefined,
    () => {
      libraryEditing(this)?.touch();
      this.#changed();
    },
    () => !!this.#readable() && canEditLibrary(this),
  );
  readonly #listeners = new Set<() => void>();
  readonly #read = new AbortController();
  readonly #requests = new ModelRequests(
    () => this.#worker,
    (error) => this.#show({ status: error instanceof RangeError ? "capacity" : "failed" }),
  );
  #worker: ModelWorker | undefined;
  #file: Blob | undefined;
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
    this.parts = new ModelPlates(
      this.#document,
      this.#requests,
      () => this.#readable(),
      this.signal,
      () => this.#show({ status: "library-access" }),
      kernelBase,
    );
    this.plans = new PlatePlans(this.library?.saved, this.#document, this.parts.capture);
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
    bindRecoveredSession(this, captured.scope);
    if (captured.source !== this.source || captured.name !== this.name) throw new TypeError("Invalid Slicer snapshot");
    const library = this.library;
    if (library && !sameLibraryAccess(library)) this.#show({ status: "library-access" });
    else this.#start(captured.file, start, kernelBase, captured);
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
  #start(file: Blob, start: () => ModelWorker, kernelBase: string | undefined, resume?: Resume) {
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
      } else this.#startModel(worker, file, kernelBase, resume);
    } catch (error) {
      this.#show({ status: error instanceof RangeError ? "capacity" : "failed" });
    }
  }

  #startModel(worker: ModelWorker, file: Blob, kernelBase: string | undefined, resume?: Resume) {
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (worker !== this.#worker) return;
      if (data.type === "opened") return void this.#opened(data.result, file, resume);
      this.#requests.receive(data);
    });
    worker.postMessage({ type: "open", name: this.name, file, ...(kernelBase && { kernelBase }) } satisfies ToWorker);
  }

  async #opened(result: Opened, file: Blob, resume?: Resume) {
    if (result.status !== "ready") return this.#show(result);
    const preparing = prepareReopen(this, resume);
    const restored = preparing instanceof Promise ? await preparing : preparing;
    if (this.signal.aborted) return;
    if (typeof restored === "string") return this.#show({ status: restored });
    this.#file = file;
    openEditableDocument(this.#document, result, restored.resume);
    this.#show(result);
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
  get physicalTarget() {
    return this.#document.physicalTarget;
  }
  setPhysicalTarget = this.#document.setPhysicalTarget;
  selectMaterial = this.#document.selectMaterial;
  get printSetup() {
    return this.#document.printSetup;
  }
  get editStamp() {
    return this.#document.editStamp;
  }
  get history() {
    return { ...this.#document.history, discard: this.#document.hasChanges };
  }
  stageDiscard = () => this.parts.stageDiscard();
  command = (command: DocumentCommand) => this.#document.command(command);
  editableSnapshot(checkpoint = false): EditableSnapshot | undefined {
    if (!this.#readable() || !this.#file) return;
    return captureEditorSnapshot(this, this.#file, this.#document, this.parts.sources, checkpoint);
  }
  writeEditable = (cancel?: AbortSignal) =>
    saveEditable(this, this.#document, this.parts.sources, this.#requests, cancel);

  onPlateInvalidated(invalidate: (plate: EditorPlateId) => void) {
    this.#document.invalidateServer = invalidate;
  }

  items = (id: EditorPlateId, offset: number) => this.parts.items(id, offset);
  preview = (id: EditorPlateId) => this.parts.preview(id);
  preparePlate = (id: EditorPlateId, cancel?: AbortSignal, volume?: ValidationVolume | null) =>
    this.parts.prepare(id, cancel, volume);

  async warnings(offset: number): Promise<readonly Notice[] | undefined> {
    if (!this.#readable()) return;
    const answer = await this.#requests.page({ type: "warnings", offset });
    return answer?.type === "warnings" ? answer.rows : undefined;
  }

  #readable() {
    const { shown, library } = this;
    return shown.status === "ready" && (!library || sameLibraryAccess(library)) ? shown : undefined;
  }

  #show(result: OpenResult) {
    const library = this.library;
    this.#shown = library && !sameLibraryAccess(library) ? { status: "library-access" } : result;
    this.#settle(this.#shown);
    if (!this.ready) this.#read.abort();
    if (this.#shown.status !== "ready") this.#stop();
    this.#changed();
  }

  editingChanged = () => this.#changed();

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  #stop() {
    this.parts.sources.close();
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
