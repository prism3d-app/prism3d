import type { OpenSession } from "@prism3d/shared/runtime";
import type { ValidationVolume } from "../physical-target/reference-volume";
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
import { ModelPlates } from "./model-plates";
import { ModelRequests } from "./model-requests";
import { changedMembership } from "./part-membership";
import type { IntakeSource } from "./part-sources";
import { PlatePlans } from "./plate-plans";
import { volumeRefusal } from "./plate-volume";
import { listenForFailure, type ModelWorker, readToolpath, startModelWorker, startToolpathWorker } from "./worker-port";
import type { FromWorker, Notice, Opened, ToWorker } from "./worker-side";

export type OpenResult = Opened | ToolpathResult | { readonly status: LibraryError };

interface Resume {
  readonly document: DocumentSnapshot;
  readonly sources: readonly IntakeSource[];
}

export class OpenModel implements OpenSession {
  readonly address = "/workspace/slicer";
  readonly plans: PlatePlans;
  readonly parts: ModelPlates;
  readonly #document = new EditorDocument(
    () => this.#readable() !== undefined,
    () => this.#changed(),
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
    this.plans = new PlatePlans(this.library?.saved, this.#document, async (editorPlate, plan, signal, volume) => {
      const check = volume ? this.parts.volume.check(editorPlate, volume) : undefined;
      const blocked = check && (await volumeRefusal(check, signal));
      if (blocked) return blocked;
      const selected = this.#document.read(editorPlate);
      if (selected?.sourceNumber == null || changedMembership(selected.membership)) return "geometry";
      const plate = selected.sourceNumber;
      const reply = await this.#requests.prepare({ type: "snapshot", plate, editorPlate, plan }, signal);
      if (check?.current() === false) return "stale";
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
    const status = resume?.sources.length ? await this.parts.sources.restore(resume.sources) : "ready";
    if (this.signal.aborted) return;
    if (status !== "ready") return this.#show({ status });
    this.#file = file;
    this.#document.open(result.plates, resume && structuredClone(resume.document));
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

  get history() {
    return { ...this.#document.history, discard: this.#document.hasChanges };
  }

  stageDiscard = () => this.parts.stageDiscard();

  command(command: DocumentCommand) {
    return this.#document.command(command);
  }

  editableSnapshot(): EditableSnapshot | undefined {
    if (!this.#readable() || !this.#file) return;
    const document = this.#document.snapshot();
    return rememberSnapshot({
      name: this.name,
      source: this.source,
      file: this.#file,
      document,
      sources: this.parts.sources.snapshot(document),
    });
  }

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
