import type { BuildStep } from "../build/build-step";
import { Builder, type BuiltBody } from "../build/builder";
import type { Failure } from "../build/failure";
import type { Context } from "../design/change";
import type { Design, NewId } from "../design/design";
import { DesignHistory, type DesignState } from "../design/history";
import type { PartReference } from "../design/references";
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
  /** The last result in which every step worked. */
  readonly view?: View | undefined;
  /** The steps that failed in the newest result, and why. */
  readonly failures: ReadonlyMap<string, Failure>;
  /** The engine ran out of memory, could not start or broke. The design is safe, and a change or `retry` starts it. */
  readonly stopped?: "memory" | "fault" | undefined;
}

type Result = Pick<Snapshot, "isBuilding" | "view" | "failures" | "stopped">;

export interface SessionOptions {
  readonly design: Design;
  readonly types: StepTypes<BuildStep>;
  readonly newId: NewId;
  readonly start: () => Promise<Engine>;
  /** For the log. The snapshot says what the person needs to know. */
  readonly onFault: (error: unknown) => void;
}

/** One open design: it takes commands, and builds the newest state. It lasts until the design is closed. */
export class DesignSession {
  readonly #history: DesignHistory;
  readonly #options: SessionOptions;
  readonly #listeners = new Set<() => void>();
  #builder: Promise<Builder> | undefined;
  #result: Result = { isBuilding: false, failures: new Map() };
  #snapshot: Snapshot;
  #isClosed = false;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#history = new DesignHistory(options.design, options);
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

  retry() {
    if (this.#result.stopped) this.#rebuild();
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
    this.#publish({ isBuilding: true, stopped: undefined });
    void this.#build(number, design);
  }

  async #build(number: number, design: Design) {
    const isWanted = () => !this.#isClosed && number === this.#history.state.number;
    this.#builder ??= this.#start();
    const starting = this.#builder;
    try {
      const builder = await starting;
      if (!isWanted()) return;
      const built = await builder.build(design);
      if (!built) return;
      const result = built.ok
        ? { view: { number, bodies: built.bodies }, failures: new Map() }
        : { failures: built.failures };
      this.#publish({ isBuilding: false, ...result });
    } catch (error) {
      if (this.#builder === starting) this.#builder = undefined;
      if (isWanted()) this.#stop(error);
    }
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
    return { state, canUndo, canRedo, ...this.#result };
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
    this.#result = { ...this.#result, ...change };
    this.#snapshot = this.#now();
    for (const listener of this.#listeners) this.#tell(listener);
  }
}
