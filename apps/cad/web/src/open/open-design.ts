import type { OpenSession } from "@prism3d/shared/runtime";
import type { CutInput, ExtrudeInput } from "../build/extrude";
import type { FacePick } from "../build/face-repair";
import type { Measurement, ViewPart } from "../build/measurement";
import { type Design, EMPTY_DESIGN } from "../design/design";
import type { CutPreview } from "./cut-preview";
import { DrawStore } from "./drawing";
import { InLibrary } from "./in-library";
import type { Place } from "./keeper";
import { OpenWorker, type WorkerNote } from "./open-worker";
import { keepDrawing, type Origin, opening, openingMessage, placeOf, reopening, workerFailed } from "./origin";
import { askCurrent } from "./requests";
import { nameOf, type SavedDesign } from "./saved-design";
import { startWorker } from "./start-worker";
import type { Answer, Refused, Shown } from "./worker-messages";

export type { CutPreview } from "./cut-preview";
export const CAD_ADDRESS = "/workspace/cad";

/** The handle to one open design. Its worker holds the design and the engine, and runs until this is closed. */
export class OpenDesign implements OpenSession {
  readonly address = CAD_ADDRESS;
  /** Only the agent works on or stops. A design that is building is still just open. */
  readonly state = "open";
  readonly drawing = new DrawStore();
  readonly #listeners = new Set<() => void>();
  readonly #library: InLibrary;
  #name: string;
  #worker: OpenWorker | undefined;
  #shown: Shown;
  #isClosed = false;
  #hasChanged = false;
  #place: Place | undefined;
  readonly #opening = Promise.withResolvers<Refused | undefined>();
  /** Settles once there is a design to show, with why there is not when the file cannot be opened. */
  readonly opened = this.#opening.promise;

  constructor(
    name: string,
    private readonly source: Design | Blob,
    private readonly origin: Origin = {},
    private readonly start = startWorker,
  ) {
    this.#shown = opening(source instanceof Blob ? EMPTY_DESIGN : source);
    this.#name = name;
    this.#library = new InLibrary(origin.saved, Boolean(origin.draft));
    this.#place = placeOf(name, origin, !this.isOwnDesign);
    if (this.#place) globalThis.addEventListener("beforeunload", this.#warn);
    this.#open();
  }

  get name() {
    return this.#name;
  }

  get saved() {
    return this.#library.revision;
  }

  get isSaved() {
    return this.#library.has(this.#shown.state.number);
  }

  get isFromDevice() {
    return this.source instanceof Blob && !this.origin.saved && !this.origin.draft;
  }

  get isOwnDesign() {
    return !(this.isFromDevice || this.origin.saved || this.origin.draft?.isFromDevice);
  }

  /** Has changes that this browser could not keep, so they end with this design. */
  get isAtRisk() {
    return this.#shown.kept === "failed";
  }

  /** The newest changes are not in this browser, or not yet. */
  get isUnkept() {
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

  /** Undefined when the worker stopped or the design closed before it answered. */
  async run(command: unknown) {
    return this.#forChange()?.change((id) => ({ type: "run", id, command, seen: this.#shown.state.number }));
  }

  /** `seen` is the view number, not the number of a newer design being built. */
  async measure(seen: number, picks: readonly ViewPart[]): Promise<Measurement | undefined> {
    const isShown = () => this.#shown.view?.number === seen && this.drawing.status === "ready";
    return this.#worker?.measure(seen, picks, () => !this.#isClosed && !this.#shown.stopped && isShown());
  }

  /** A separate drawing of the input to the failed step, not a change to the shown model. */
  prepareFaceRepair(seen: number) {
    const isCurrent = () => Boolean(this.shown.repair);
    return this.#readDrawing(seen, isCurrent, (worker) => worker.prepareFaceRepair(seen));
  }

  /** A separate drawing with just the candidate body, from the current design state. */
  previewExtrude(seen: number, input: ExtrudeInput) {
    const isCurrent = () => this.#shown.view?.number === seen && !this.#shown.stopped;
    return this.#readDrawing(seen, isCurrent, (worker) => worker.previewExtrude(seen, input));
  }

  /** Separate mesh-only drawing: uncut target first, then the solids the cut would remove. */
  previewCut(seen: number, input: CutInput, editing?: string): Promise<CutPreview | undefined> {
    const isCurrent = () => !this.#shown.isBuilding && (editing !== undefined || this.#shown.view?.number === seen);
    return this.#readDrawing(seen, isCurrent, (worker) => worker.previewCut(seen, input, editing));
  }

  async replaceFace(seen: number, part: FacePick): Promise<Answer | undefined> {
    if (!this.shown.repair || !this.#canEdit(seen)) return undefined;
    return this.#forChange()?.change((id) => ({ type: "replace-face", id, seen, part }));
  }

  undo = () => void this.#forChange()?.change((id) => ({ type: "undo", id }));
  redo = () => void this.#forChange()?.change((id) => ({ type: "redo", id }));

  #readDrawing<T>(seen: number, isCurrent: () => boolean, ask: (worker: OpenWorker) => Promise<T | undefined>) {
    return askCurrent(() => (this.#canEdit(seen) && isCurrent() ? this.#worker : undefined), ask);
  }

  #canEdit(seen: number) {
    return !this.#isClosed && !this.editing?.readOnly && !this.#shown.unavailable && seen === this.#shown.state.number;
  }

  #forChange() {
    if (!this.#worker || this.#isClosed || this.editing?.readOnly) return undefined;
    this.#hasChanged = true;
    this.editing?.touch();
    return this.#worker;
  }

  /** Its `.cad` file as it is now, with its last shapes. Undefined when there cannot be one. */
  pack() {
    return this.#worker?.pack() ?? Promise.resolve(undefined);
  }

  /** `file` is in Library now as that revision. Changes since it was packed stay unsaved. */
  setSaved(saved: SavedDesign, file: Blob) {
    const number = this.#library.save(saved, file);
    this.#name = nameOf(saved.fileName);
    this.#place &&= { ...this.#place, name: this.#name, saved };
    this.#worker?.send({ type: "saved", number, name: this.#name, revision: saved });
    this.#follow();
    this.#tell();
  }

  #follow() {
    if (this.saved && !this.#shown.unavailable) void this.editing?.follow(this.saved, () => this.#tell());
  }

  /** Stop building and leave the design as it is. The worker hears of it once the engine has done what it is doing. */
  pause() {
    if (!this.#shown.isBuilding) return;
    this.#show({ ...this.#shown, isBuilding: false, isPaused: true });
    this.#worker?.send({ type: "pause" });
  }

  /** Build again after a pause, or after the engine stopped. When the worker itself is gone, another one opens the design as it was. */
  retry() {
    if (this.#isClosed) return;
    if (this.#worker) return this.#worker.send({ type: "retry" });
    const next = reopening(this.#shown);
    this.#library.restart(this.#shown.state.number, next.state.number);
    this.#show(next);
    this.#open(this.#shown.unavailable ? undefined : this.#shown.state.design);
  }

  /** Nothing is heard from it after this. Its worker ends once the last change is kept. */
  close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.drawing.clear();
    this.editing?.end();
    this.#listeners.clear();
    globalThis.removeEventListener("beforeunload", this.#warn);
    if (!this.#place || !this.#hasChanged || !this.#worker) return this.#end();
    this.#worker.finish(() => this.#end());
  }

  #open(design?: Design) {
    const worker: OpenWorker = new OpenWorker(
      this.start(),
      (note) => worker === this.#worker && this.#receive(note),
      () => worker === this.#worker && this.#fail("failed"),
    );
    this.#worker = worker;
    worker.send(openingMessage(this.source, design, this.#shown, this.#place));
  }

  #receive(message: WorkerNote) {
    if (message.type === "closed") return this.#end();
    if (this.#isClosed) return;
    // The accompanying `shown` is sent immediately after this packet.
    if (message.type === "drawn") return this.drawing.receive(message);
    if (message.type === "shown") {
      const { shown } = message;
      if (this.#place && shown.draft) this.#place = { ...this.#place, id: shown.draft };
      // While it is written again, changes that could not be kept are still only here.
      const next: Shown = this.isAtRisk && shown.kept !== "kept" ? { ...shown, kept: "failed" } : shown;
      this.#show(keepDrawing(next, this.#shown, this.drawing.bodies.length > 0));
      this.#follow();
      return this.#opening.resolve(undefined);
    }
    if (message.type === "changed") return this.#show({ ...this.#shown, ...message.change });
    if (message.type === "refused") return this.#fail(message.reason);
    if (message.type === "packed") return message.file && this.#library.packed(message.file, message.number);
    this.#tell();
  }

  #fail(reason: Refused) {
    this.#end();
    if (this.#isClosed) return;
    this.#show(workerFailed(this.#shown));
    this.#opening.resolve(reason);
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

  #tell() {
    for (const listener of this.#listeners) listener();
  }
}
