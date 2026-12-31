import { Builder, type Built } from "../build/builder";
import { CUT_UNAVAILABLE } from "../build/cut-preview";
import type { FacePreviewRequest } from "../build/extrude-face-preview";
import type { SolidPreview } from "../build/solid-preview";
import type { Context } from "../design/change";
import type { Design } from "../design/design";
import { DesignHistory } from "../design/history";
import type { PartReference } from "../design/references";
import { refuse } from "../design/refusal";
import type { SourceFiles } from "../design/source-files";
import { EngineFailure } from "../engine/engine";
import { type Part, referenceTo } from "../engine/find";
import type { SessionOptions } from "./options";
import { faceReplacement } from "./replace-face";
import type { BuildResult, Snapshot } from "./snapshot";

export type { Snapshot, View } from "./snapshot";

/** One open design: it takes commands, and builds the newest state. It lasts until the design is closed. */
export class DesignSession {
  readonly #history: DesignHistory;
  readonly #options: SessionOptions;
  readonly #listeners = new Set<() => void>();
  #builder: Promise<Builder> | undefined;
  #failedBuilder: Builder | undefined;
  #result: BuildResult = { isBuilding: false, isPaused: false, failures: new Map() };
  #viewed: { readonly design: Design; readonly builder?: Builder } | undefined;
  #snapshot: Snapshot;
  #isClosed = false;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#history = new DesignHistory(options.design, options, options.number, { files: options.files });
    this.#snapshot = this.#now();
    this.#rebuild();
  }

  get snapshot() {
    return this.#snapshot;
  }

  get recoveryFiles() {
    return this.#history.recoveryFiles;
  }

  capture() {
    return this.#history.capture();
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** `seen` is the state the sender made the command from. */
  run(command: unknown, seen: number, by: Context["by"], files?: SourceFiles) {
    const outcome = this.#history.run(command, seen, by, files);
    if (outcome.ok) this.#rebuild();
    return outcome;
  }

  ask<T>(seen: number, read: (builder: Builder) => T) {
    if (this.#isClosed || seen !== this.#result.view?.number) return undefined;
    return this.#viewed?.builder && read(this.#viewed.builder);
  }
  previewSolid(seen: number, request: SolidPreview) {
    const { number, design } = this.#history.state;
    if (this.#result.isBuilding || seen !== number) return undefined;
    return this.#preview(() => this.ask(seen, (builder) => builder.previewSolid(design, request)));
  }
  previewCut(seen: number, input: unknown, editing: unknown) {
    const { number, design } = this.#history.state;
    if (this.#isClosed || seen !== number || this.#result.isBuilding) return undefined;
    if (seen === this.#result.view?.number)
      return this.#preview(() => this.#viewed?.builder?.previewCut(design, input, editing, "shown")) ?? CUT_UNAVAILABLE;
    // Only an edit to a failed cut can use the current failed build. The older view is never an input.
    return this.#previewFailedCut(design, input, editing);
  }
  #previewFailedCut(design: Design, input: unknown, editing: unknown) {
    const builder = this.#failedBuilder;
    if (typeof editing !== "string" || !builder) return undefined;
    const reason = this.#result.failures.get(editing)?.reason;
    if (reason !== "cut" && reason !== "impossible") return CUT_UNAVAILABLE;
    return this.#preview(() => builder.previewCut(design, input, editing, "failed")) ?? CUT_UNAVAILABLE;
  }

  extrudeFace(seen: number, request: FacePreviewRequest) {
    const { number, design } = this.#history.state;
    if (this.#isClosed || seen !== number || this.#result.isBuilding) return undefined;
    const failed = this.#result.view?.number !== seen;
    if (failed && !this.#result.failures.has(request.editing ?? "")) return undefined;
    const builder = failed ? this.#failedBuilder : this.#viewed?.builder;
    return this.#preview(() => builder?.extrudeFace(design, request, failed));
  }
  #preview<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch (error) {
      this.#forgetEngine();
      this.#stop(error);
      return undefined;
    }
  }
  prepareFaceRepair(seen: number) {
    return this.#isClosed || seen !== this.#history.state.number ? undefined : this.#result.repairSite?.draw();
  }

  replaceFace(seen: number, picked: unknown) {
    const { number, design } = this.#history.state;
    if (seen !== number) return refuse({ code: "changed", state: number });
    const repair = this.#result.repairSite;
    if (this.#isClosed || !repair) return undefined;
    const replacement = faceReplacement(this.#options.types, design, repair, picked);
    return replacement?.ok ? this.run(replacement.value, seen, "person") : replacement;
  }

  undo() {
    if (!this.#history.canUndo) return;
    this.#history.undo();
    this.#rebuild();
  }

  redo() {
    if (!this.#history.canRedo) return;
    this.#history.redo();
    this.#rebuild();
  }

  /** Leaves the design as it is, and builds nothing until `retry`. */
  pause() {
    if (!this.#result.isBuilding) return;
    this.#cancel();
    this.#publish({ isBuilding: false, isPaused: true });
  }

  /** Builds again after a pause, or after the engine stopped. */
  retry() {
    if (!this.#result.stopped && !this.#result.isPaused) return;
    this.#result = { ...this.#result, isPaused: false };
    this.#rebuild(false);
  }

  /** What a command should say to point at something in view, or undefined when it could not be found again. */
  referenceTo(kind: PartReference["kind"], part: Part) {
    return referenceTo(this.#result.view?.bodies.map(({ topology }) => topology) ?? [], kind, part);
  }

  /** Nothing is published after this. The worker that holds the engine is stopped by its owner. */
  close() {
    this.#isClosed = true;
    this.#listeners.clear();
  }

  #rebuild(reuseView = true) {
    if (this.#isClosed) return;
    this.#failedBuilder = undefined;
    const { number, design } = this.#history.state;
    // It opens to the result in its file, and no command can change it.
    if (this.#options.types.unavailable(design.steps).length) return;
    if (reuseView && this.#showAgain(number, design)) return;
    if (this.#result.isPaused) return this.#publish({});
    this.#publish({ isBuilding: true, stopped: undefined });
    void this.#build(number, design);
  }

  /** After an undo the view can be right as it is. Then nothing is built, whatever the engine is doing. */
  #showAgain(number: number, design: Design) {
    const { view } = this.#result;
    if (!view || design !== this.#viewed?.design) return false;
    this.#cancel();
    this.#publish({
      view: { ...view, number },
      isBuilding: false,
      isPaused: false,
      failures: new Map(),
      stopped: undefined,
    });
    return true;
  }

  #cancel() {
    // An engine that could not start is reported by who waits for it.
    void this.#builder?.then(
      (builder) => builder.cancel(),
      () => undefined,
    );
  }

  async #build(number: number, design: Design) {
    const files = this.#history.readSources();
    const { start, types } = this.#options;
    this.#builder ??= (async () => new Builder(await start(), types))();
    const starting = this.#builder;
    try {
      const builder = await starting;
      if (!this.#isWanted(number)) return;
      const built = await builder.build(design, this.#options.onStep, files);
      if (built && this.#isWanted(number) && this.#builder === starting) this.#built(number, design, builder, built);
    } catch (error) {
      if (this.#builder === starting) this.#forgetEngine();
      if (this.#isWanted(number)) this.#stop(error);
    }
  }

  #isWanted(number: number) {
    return this.#result.isBuilding && number === this.#history.state.number && !this.#isClosed;
  }

  #forgetEngine() {
    this.#builder = undefined;
    this.#failedBuilder = undefined;
    if (this.#viewed) this.#viewed = { design: this.#viewed.design }; // Keep the drawing, not its solids.
  }

  #built(number: number, design: Design, builder: Builder, built: Built) {
    this.#failedBuilder = built.ok ? undefined : builder;
    if (!built.ok) return this.#publish({ isBuilding: false, failures: built.failures, repairSite: built.repair });
    const frames = builder.show(built.bodies);
    this.#viewed = { design, builder };
    this.#publish({ isBuilding: false, view: { number, bodies: built.bodies, ...frames }, failures: new Map() });
  }

  #stop(error: unknown) {
    this.#options.onFault(error);
    const isMemory = error instanceof EngineFailure && error.reason === "memory";
    // What failed before may be repaired or gone by now.
    this.#publish({ isBuilding: false, failures: new Map(), stopped: isMemory ? "memory" : "fault" });
  }

  #now(): Snapshot {
    const { state, canUndo, canRedo } = this.#history;
    const { repairSite, ...result } = this.#result;
    return { state, canUndo, canRedo, ...result, repair: repairSite?.target };
  }
  /** A listener that throws is not a fault in the engine, and the others still hear. */
  #tell(listener: () => void) {
    try {
      listener();
    } catch (error) {
      this.#options.onFault(error);
    }
  }

  #publish(change: Partial<BuildResult>) {
    if (this.#isClosed) return;
    this.#result = { ...this.#result, repairSite: undefined, ...change };
    this.#snapshot = this.#now();
    for (const listener of this.#listeners) this.#tell(listener);
  }
}
