import type { BuildStep } from "../build/build-step";
import { Builder, type Built, type BuiltBody } from "../build/builder";
import type { FaceRepair, FaceRepairSite } from "../build/face-repair";
import type { Failure } from "../build/failure";
import type { Context } from "../design/change";
import type { Design, NewId } from "../design/design";
import { faceLeaf, replaceFaceInput } from "../design/fields";
import { DesignHistory, type DesignState } from "../design/history";
import type { PartReference } from "../design/references";
import { invalid, refuse } from "../design/refusal";
import type { StepTypes } from "../design/step-types";
import { type Engine, EngineFailure } from "../engine/engine";
import { type Part, referenceTo } from "../engine/find";

export interface View {
  /** The state it was built from. It is older than the design while that builds, and when a step fails. */
  readonly number: number;
  readonly bodies: readonly BuiltBody[];
}

export interface Snapshot {
  readonly state: DesignState;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly isBuilding: boolean;
  /** The person stopped building. The view stays as it is until `retry`, or until the design is what it shows again. */
  readonly isPaused: boolean;
  /** The last result in which every step worked. */
  readonly view?: View | undefined;
  /** The steps that failed in the newest result, and why. */
  readonly failures: ReadonlyMap<string, Failure>;
  /** The first failed step's repairable face, for this snapshot's design number only. */
  readonly repair?: FaceRepair | undefined;
  /** The engine ran out of memory, could not start or broke. The design is safe, and a change or `retry` starts it. */
  readonly stopped?: "memory" | "fault" | undefined;
}

type Result = Pick<Snapshot, "isBuilding" | "isPaused" | "view" | "failures" | "stopped"> & {
  readonly repairSite?: FaceRepairSite | undefined;
};

export interface SessionOptions {
  readonly design: Design;
  readonly number?: number | undefined;
  readonly types: StepTypes<BuildStep>;
  readonly newId: NewId;
  readonly start: () => Promise<Engine>;
  /** Hears of each step before it is built. */
  readonly onStep?: (step: string) => void;
  /** For the log. The snapshot says what the person needs to know. */
  readonly onFault: (error: unknown) => void;
}

/** One open design: it takes commands, and builds the newest state. It lasts until the design is closed. */
export class DesignSession {
  readonly #history: DesignHistory;
  readonly #options: SessionOptions;
  readonly #listeners = new Set<() => void>();
  #builder: Promise<Builder> | undefined;
  #result: Result = { isBuilding: false, isPaused: false, failures: new Map() };
  #viewed: { readonly design: Design; readonly builder?: Builder } | undefined;
  #snapshot: Snapshot;
  #isClosed = false;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#history = new DesignHistory(options.design, options, options.number);
    this.#snapshot = this.#now();
    this.#rebuild();
  }

  /** The same object until something changes. */
  get snapshot() {
    return this.#snapshot;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** `seen` is the state the sender made the command from. */
  run(command: unknown, seen: number, by: Context["by"]) {
    const outcome = this.#history.run(command, seen, by);
    if (outcome.ok) this.#rebuild();
    return outcome;
  }

  measure(seen: number, picks: unknown) {
    if (this.#isClosed || seen !== this.#result.view?.number) return undefined;
    return this.#viewed?.builder?.measure(picks);
  }

  prepareFaceRepair(seen: number) {
    return this.#isClosed || seen !== this.#history.state.number ? undefined : this.#result.repairSite?.draw();
  }

  replaceFace(seen: number, picked: unknown) {
    const { number, design } = this.#history.state;
    if (seen !== number) return refuse({ code: "changed", state: number });
    const repair = this.#result.repairSite;
    if (this.#isClosed || !repair) return undefined;
    const step = design.steps.find(({ id }) => id === repair.target.step);
    const leaf = step && faceLeaf(this.#options.types.leaves(step), repair.target.field);
    if (!step || !leaf) return undefined;
    const face = repair.referenceFor(picked);
    if (!face) return invalid("part");
    const input = replaceFaceInput(step.input, leaf, face);
    return this.run({ type: "step.change", step: step.id, input }, seen, "person");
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
    this.#rebuild();
  }

  /** What a command should say to point at something in view, or undefined when it could not be found again. */
  referenceTo(kind: PartReference["kind"], part: Part) {
    const bodies = this.#result.view?.bodies ?? [];
    return referenceTo(
      bodies.map(({ topology }) => topology),
      kind,
      part,
    );
  }

  /** Nothing is published after this. The worker that holds the engine is stopped by its owner. */
  close() {
    this.#isClosed = true;
    this.#listeners.clear();
  }

  #rebuild() {
    if (this.#isClosed) return;
    const { number, design } = this.#history.state;
    // It opens to the result in its file, and no command can change it.
    if (this.#options.types.unavailable(design.steps).length) return;
    if (this.#showAgain(number, design)) return;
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
    this.#builder ??= this.#start();
    const starting = this.#builder;
    try {
      const builder = await starting;
      if (!this.#isWanted(number)) return;
      const built = await builder.build(design, this.#options.onStep);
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
    if (this.#viewed) this.#viewed = { design: this.#viewed.design }; // Keep the drawing, not its solids.
  }

  #built(number: number, design: Design, builder: Builder, built: Built) {
    if (!built.ok) return this.#publish({ isBuilding: false, failures: built.failures, repairSite: built.repair });
    builder.show(built.bodies);
    this.#viewed = { design, builder };
    this.#publish({ isBuilding: false, view: { number, bodies: built.bodies }, failures: new Map() });
  }

  #stop(error: unknown) {
    this.#options.onFault(error);
    const isMemory = error instanceof EngineFailure && error.reason === "memory";
    // What failed before may be repaired or gone by now.
    this.#publish({ isBuilding: false, failures: new Map(), stopped: isMemory ? "memory" : "fault" });
  }

  async #start() {
    return new Builder(await this.#options.start(), this.#options.types);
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

  #publish(change: Partial<Result>) {
    if (this.#isClosed) return;
    this.#result = { ...this.#result, repairSite: undefined, ...change };
    this.#snapshot = this.#now();
    for (const listener of this.#listeners) this.#tell(listener);
  }
}
