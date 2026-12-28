import type { OpenSession } from "@prism3d/shared/runtime";
import { type Design, EMPTY_DESIGN } from "../design/design";
import type { Outcome } from "../design/refusal";
import { DrawStore } from "./drawing";
import { InLibrary } from "./in-library";
import type { Place } from "./keeper";
import { type Origin, opening, placeOf, reopening } from "./origin";
import { Requests } from "./requests";
import { nameOf, type SavedDesign } from "./saved-design";
import { type DesignWorker, startWorker } from "./start-worker";
import type { FromWorker, Refused, Shown, ToWorker } from "./worker-side";

export const CAD_ADDRESS = "/workspace/cad";

type Answer = Outcome<readonly string[]>;

/** How long to wait for the last change to be kept, in milliseconds. */
export const LAST_WRITE = 10_000;

/** The handle to one open design. Its worker holds the design and the engine, and runs until this is closed. */
export class OpenDesign implements OpenSession {
  readonly address = CAD_ADDRESS;
  /** Only the agent works on or stops. A design that is building is still just open. */
  readonly state = "open";
  readonly drawing = new DrawStore();
  readonly #listeners = new Set<() => void>();
  readonly #changes = new Requests<Answer>();
  readonly #files = new Requests<Blob>();
  readonly #library: InLibrary;
  #name: string;
  #worker: DesignWorker | undefined;
  #shown: Shown;
  #isClosed = false;
  #hasChanged = false;
  #lastWrite: ReturnType<typeof setTimeout> | undefined;
  #place: Place | undefined;
  #settle: (refused: Refused | undefined) => void = () => undefined;
  /** Settles once there is a design to show, with why there is not when the file cannot be opened. */
  readonly opened = new Promise<Refused | undefined>((resolve) => {
    this.#settle = resolve;
  });

  /** `source` is the design to start with, or a `.cad` file to read it from. */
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

  /** The revision in Library that it was opened from or saved as. */
  get saved() {
    return this.#library.revision;
  }

  /** Library has it as it is now. */
  get isSaved() {
    return this.#library.has(this.#shown.state.number);
  }

  get isFromDevice() {
    return this.source instanceof Blob && !this.origin.saved && !this.origin.draft;
  }

  /** It was started here, and not from a file. */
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
    return Boolean(this.#place) && (this.#changes.isWaiting || kept === "writing" || kept === "failed");
  }

  get editing() {
    return this.origin.editing;
  }

  get shown() {
    return this.#shown;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Undefined when the worker stopped or the design closed before it answered. */
  run(command: unknown) {
    if (!this.#canChange()) return Promise.resolve(undefined);
    return this.#changes.ask((id) => this.#send({ type: "run", id, command, seen: this.#shown.state.number }));
  }

  undo = () => this.#step("undo");

  redo = () => this.#step("redo");

  #canChange() {
    if (!this.#worker || this.editing?.readOnly) return false;
    this.#hasChanged = true;
    this.editing?.touch();
    return true;
  }

  #step(type: "undo" | "redo") {
    if (this.#canChange()) void this.#changes.ask((id) => this.#send({ type, id }));
  }

  /** Its `.cad` file as it is now, with its last shapes. Undefined when there cannot be one. */
  pack() {
    if (!this.#worker) return Promise.resolve(undefined);
    return this.#files.ask((id) => this.#send({ type: "pack", id }));
  }

  /** `file` is in Library now as that revision. Changes since it was packed stay unsaved. */
  setSaved(saved: SavedDesign, file: Blob) {
    const number = this.#library.save(saved, file);
    this.#name = nameOf(saved.fileName);
    this.#place &&= { ...this.#place, name: this.#name, saved };
    this.#send({ type: "saved", number, name: this.#name, revision: saved });
    this.#follow();
    this.#tell();
  }

  /** What can only be viewed keeps nobody from editing it. */
  #follow() {
    if (this.saved && !this.#shown.unavailable) void this.editing?.follow(this.saved, () => this.#tell());
  }

  /** Stop building and leave the design as it is. The worker hears of it once the engine has done what it is doing. */
  pause() {
    if (!this.#shown.isBuilding) return;
    this.#show({ ...this.#shown, isBuilding: false, isPaused: true });
    this.#send({ type: "pause" });
  }

  /** Build again after a pause, or after the engine stopped. When the worker itself is gone, another one opens the design as it was. */
  retry() {
    if (this.#isClosed) return;
    if (this.#worker) return this.#send({ type: "retry" });
    this.#library.restart(this.#shown.state.number);
    this.#show(reopening(this.#shown));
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
    this.#send({ type: "close" });
    this.#dropAnswers();
    this.#lastWrite = setTimeout(() => this.#end(), LAST_WRITE);
  }

  /** `design` is what it has become since it was first opened. */
  #open(design?: Design) {
    const worker = this.start();
    this.#worker = worker;
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (worker === this.#worker) this.#receive(data);
    });
    // It could not be loaded, or something in it broke. The browser has already logged why.
    worker.addEventListener("error", () => worker === this.#worker && this.#fail("failed"));
    const { source } = this;
    const keeping = { place: this.#place, isChanged: this.#shown.kept !== undefined };
    if (source instanceof Blob) this.#send({ type: "read", file: source, design, ...keeping });
    else this.#send({ type: "open", design: design ?? source, ...keeping });
  }

  #send(message: ToWorker) {
    this.#worker?.postMessage(message);
  }

  #receive(message: FromWorker) {
    if (message.type === "closed") return this.#end();
    if (this.#isClosed) return;
    // The accompanying `shown` is sent immediately after this packet.
    if (message.type === "drawn") return this.drawing.receive(message);
    if (message.type === "shown") {
      this.#show(this.#afterFailure(message.shown));
      this.#follow();
      return this.#settle(undefined);
    }
    if (message.type === "changed") return this.#show({ ...this.#shown, ...message.change });
    if (message.type === "refused") return this.#fail(message.reason);
    if (message.type === "packed") {
      if (message.file) this.#library.packed(message.file, message.number);
      return this.#files.answer(message.id, message.file);
    }
    this.#changes.answer(message.id, message.outcome);
    this.#tell();
  }

  /** While it is written again, changes that could not be kept are still only here. */
  #afterFailure(shown: Shown): Shown {
    if (this.#place && shown.draft) this.#place = { ...this.#place, id: shown.draft };
    return this.isAtRisk && shown.kept !== "kept" ? { ...shown, kept: "failed" } : shown;
  }

  /** Before it has opened, that says why. After that, the design can be tried again. */
  #fail(reason: Refused) {
    this.#end();
    if (this.#isClosed) return;
    // What was being written may not have been.
    const kept = this.#shown.kept === "writing" ? "failed" : this.#shown.kept;
    this.#show({ ...this.#shown, isBuilding: false, canUndo: false, canRedo: false, stopped: "fault", kept });
    this.#settle(reason);
  }

  #end() {
    clearTimeout(this.#lastWrite);
    this.#worker?.terminate();
    this.#worker = undefined;
    this.#dropAnswers();
  }

  #dropAnswers() {
    this.#changes.drop();
    this.#files.drop();
  }

  /** The browser asks before the tab closes or loads again. */
  #warn = (event: Event) => this.isUnkept && event.preventDefault();

  #show(shown: Shown) {
    this.#shown = shown;
    this.#tell();
  }

  #tell() {
    for (const listener of this.#listeners) listener();
  }
}
