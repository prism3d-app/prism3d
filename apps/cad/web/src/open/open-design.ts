import type { OpenSession } from "@prism3d/shared/runtime";
import { type Design, EMPTY_DESIGN } from "../design/design";
import { DesignCommands } from "./design-commands";
import { DrawStore } from "./drawing";
import { InLibrary } from "./in-library";
import type { Place } from "./keeper";
import { OpenWorker, type WorkerNote } from "./open-worker";
import * as sourceInfo from "./origin";
import { nameOf, type SavedDesign } from "./saved-design";
import { SketchVisibility } from "./sketch-visibility";
import { startWorker } from "./start-worker";
import { StepOpening } from "./step-opening";
import type { RecoveryFiles, Refused, Shown } from "./worker-messages";

/** The handle to one open design. Its worker holds the design and the engine, and runs until this is closed. */
export class OpenDesign implements OpenSession {
  readonly address = "/workspace/cad";
  readonly temporary: boolean;
  readonly drawing = new DrawStore();
  readonly sketches = new SketchVisibility();
  readonly #listeners = new Set<() => void>();
  readonly #library: InLibrary;
  #name: string;
  #worker: OpenWorker | undefined;
  #shown: Shown;
  #sources: RecoveryFiles | undefined;
  #isClosed = false;
  #hasChanged = false;
  #place: Place | undefined;
  readonly #opening = Promise.withResolvers<Refused | undefined>();
  readonly #input: StepOpening;
  readonly #commands = new DesignCommands({
    worker: () => this.#worker,
    shown: () => this.shown,
    readOnly: () => this.#isClosed || Boolean(this.editing?.readOnly),
    confirmAgentAccess: () => !this.saved || (this.editing?.confirmAgentLock() ?? false),
    notify: () => this.#tell(),
    hasDrawing: () => !this.#isClosed && this.drawing.status === "ready",
    changed: () => {
      this.#hasChanged = true;
      this.editing?.touch();
    },
  });
  readonly agent = this.#commands.agent;
  /** Settles once there is a design to show, with why there is not when the file cannot be opened. */
  readonly opened = this.#opening.promise;

  constructor(
    name: string,
    source: sourceInfo.DesignSource,
    private readonly origin: sourceInfo.Origin = {},
    private readonly start = startWorker,
  ) {
    this.temporary = origin.temporary === true;
    this.#input = new StepOpening(source);
    this.#shown = sourceInfo.opening(source instanceof Blob || "stepFile" in source ? EMPTY_DESIGN : source);
    this.#name = name;
    this.#library = new InLibrary(origin.saved, Boolean(origin.draft));
    this.#place = sourceInfo.placeOf(name, origin, !this.isOwnDesign);
    if (this.#place || this.temporary) globalThis.addEventListener("beforeunload", this.#warn);
    this.#open();
  }

  get name() {
    return this.#name;
  }

  get state(): OpenSession["state"] {
    return this.agent.busy ? "working" : this.agent.state.status === "refused" ? "stopped" : "open";
  }

  get saved() {
    return this.#library.revision;
  }

  get isSaved() {
    return this.#library.has(this.#shown.state.number);
  }
  get isFromDevice() {
    const { source } = this.#input;
    return (source instanceof Blob || "stepFile" in source) && !this.origin.saved && !this.origin.draft;
  }
  get isOwnDesign() {
    return !(this.isFromDevice || this.origin.saved || this.origin.draft?.isFromDevice);
  }

  get inspected() {
    return this.#input.result;
  }

  /** This is the first point at which the import can write a CAD draft. */
  acceptStep() {
    if (!this.#worker || this.#isClosed || !this.#input.accept()) return false;
    this.#hasChanged = true;
    if (this.#place) this.#shown = { ...this.#shown, kept: "writing" };
    this.#worker.send({ type: "open-step", place: this.#place });
    return true;
  }

  get isAtRisk() {
    return this.#shown.kept === "failed";
  }

  /** The newest changes are not in this browser, or not yet. */
  get isUnkept() {
    if (this.temporary) return !this.isSaved && (this.#hasChanged || this.isFromDevice);
    const { kept } = this.#shown;
    return Boolean(this.#place) && (Boolean(this.#worker?.isChanging) || kept === "writing" || kept === "failed");
  }

  get editing() {
    return this.origin.editing;
  }
  get shown(): Shown {
    return this.#shown.repair && (this.editing?.readOnly || this.#isClosed)
      ? { ...this.#shown, repair: undefined }
      : this.#shown;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
  operationRevision = this.#commands.operationRevision;
  run = this.#commands.run;
  measure = this.#commands.measure;
  export = this.#commands.export;
  drawAfterStep = this.#commands.drawAfterStep;
  prepareFaceRepair = this.#commands.prepareFaceRepair;
  prepareExtrudeFace = this.#commands.prepareExtrudeFace;
  previewExtrude = this.#commands.previewExtrude;
  previewExtrudeFace = this.#commands.previewExtrudeFace;
  previewCut = this.#commands.previewCut;
  previewRevolve = this.#commands.previewRevolve;
  replaceFace = this.#commands.replaceFace;
  undo = this.#commands.undo;
  undoIfCurrent = this.#commands.undoIfCurrent;
  redo = this.#commands.redo;
  pack = () => this.#worker?.pack() ?? Promise.resolve(undefined);
  /** `file` is in Library now as that revision. Changes since it was packed stay unsaved. */
  setSaved(saved: SavedDesign, file: Blob) {
    if (this.agent.busy) this.#worker?.invalidateOperation();
    const number = this.#library.save(saved, file);
    this.#name = nameOf(saved.fileName);
    this.#place &&= { ...this.#place, name: this.#name, saved };
    this.#worker?.send({ type: "saved", number, name: this.#name, revision: saved });
    if (!this.#shown.unavailable) void this.editing?.follow(saved, this.#tell);
    this.#tell();
  }

  /** Stop building and leave the design as it is. The worker hears of it once the engine has done what it is doing. */
  pause() {
    if (this.agent.busy || !this.#shown.isBuilding) return;
    this.#show({ ...this.#shown, isBuilding: false, isPaused: true });
    this.#worker?.send({ type: "pause" });
  }

  /** Build again after a pause, or after the engine stopped. When the worker itself is gone, another one opens the design as it was. */
  retry() {
    if (this.agent.busy || this.#isClosed) return;
    if (this.#worker) return this.#worker.send({ type: "retry" });
    const next = sourceInfo.reopening(this.#shown);
    this.#library.restart(this.#shown.state.number, next.state.number);
    this.#show(next);
    this.#open(this.#shown.unavailable ? undefined : this.#shown.state.design);
  }

  close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#listeners.clear();
    this.agent.close();
    this.#input.finish();
    this.#sources = undefined;
    this.drawing.clear();
    this.editing?.end();
    globalThis.removeEventListener("beforeunload", this.#warn);
    if (!this.#place || !this.#hasChanged || !this.#worker) return this.#end();
    this.#worker.finish(() => this.#end());
  }

  #open(design?: Design) {
    try {
      const worker: OpenWorker = new OpenWorker(
        this.start(),
        (note) => worker === this.#worker && this.#receive(note),
        () => worker === this.#worker && this.#fail("failed"),
      );
      this.#worker = worker;
      worker.send(sourceInfo.openingMessage(this.#input.source, design, this.#shown, this.#place, this.#sources));
    } catch (error) {
      console.error(error);
      this.#fail("failed");
    }
  }

  #receive(message: WorkerNote) {
    if (message.type === "closed") return this.#end();
    if (this.#isClosed) return;
    if (message.type === "step-inspected") {
      if (this.#input.receive(message)) this.#shown = sourceInfo.opening(message.design);
      return;
    }
    if (message.type === "step-refused") {
      this.#input.finish(message.reason);
      return this.#end();
    }
    if (message.type === "drawn") return this.drawing.receive(message);
    if (message.type === "sketch-lines") return this.sketches.receive(message.outlines);
    if (message.type === "shown") return this.#showWorker(message);
    if (message.type === "changed") return this.#show({ ...this.#shown, ...message.change });
    if (message.type === "refused") return this.#fail(message.reason);
    if (message.type === "packed") return message.file && this.#library.packed(message.file, message.number);
    this.#tell();
  }

  #showWorker({ shown, sources }: Extract<WorkerNote, { type: "shown" }>) {
    this.#sources = sources ?? this.#sources;
    if (this.#place && shown.draft) this.#place = { ...this.#place, id: shown.draft };
    const next: Shown = this.isAtRisk && shown.kept !== "kept" ? { ...shown, kept: "failed" } : shown;
    this.#show(sourceInfo.keepDrawing(next, this.#shown, this.drawing.bodies.length > 0));
    if (this.saved && !shown.unavailable) void this.editing?.follow(this.saved, this.#tell);
    this.#opening.resolve(undefined);
  }

  #fail(reason: Refused) {
    this.#end();
    if (this.#isClosed) return;
    this.#show(sourceInfo.workerFailed(this.#shown));
    this.#opening.resolve(reason);
    this.#input.finish("failed");
  }

  #end() {
    this.#worker?.end();
    this.#worker = undefined;
  }

  #warn = (event: Event) => this.isUnkept && event.preventDefault();

  #show(shown: Shown) {
    this.#shown = shown;
    this.#tell();
  }

  #tell = () => {
    if (this.editing?.readOnly) this.#worker?.invalidateOperation();
    for (const listener of this.#listeners) listener();
  };
}
