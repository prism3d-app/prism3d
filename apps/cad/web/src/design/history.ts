import { apply } from "./apply";
import type { Context } from "./change";
import type { Design, Step } from "./design";
import { accept, type Outcome, refuse } from "./refusal";
import { capture, type Revision, type SourceFiles, type SourceOptions, Sources, sourceReader } from "./source-files";

export interface DesignState {
  /** Grows with every change, undo and redo included, so that no two states share a number. */
  readonly number: number;
  readonly design: Design;
  /** Attribution follows the open history, not the saved geometry or creation credit. */
  readonly agentEdited?: readonly string[];
}

/** The one history of an open design, for the person and the agent. It lasts as long as the session. */
export class DesignHistory {
  #state: DesignState;
  readonly #sources: Sources;
  #current: Revision;
  #undone: readonly Revision[] = [];
  #earlier: readonly Revision[] = [];
  readonly #agentEdited = new WeakSet<Step>();

  constructor(
    design: Design,
    private readonly context: Omit<Context, "by">,
    number = 1,
    sources: SourceOptions = {},
  ) {
    this.#sources = new Sources(design, context.types, sources);
    this.#current = this.#sources.initial;
    this.#state = { number, design };
  }

  /** A private copy for a writer that can outlive the current revision. */
  capture() {
    return capture(this.#current);
  }

  readSources() {
    return sourceReader(this.#current.files);
  }

  get recoveryFiles() {
    return this.#sources.recovery(this.#current.files);
  }

  get state() {
    return this.#state;
  }

  get canUndo() {
    return this.#earlier.length > 0;
  }

  get canRedo() {
    return this.#undone.length > 0;
  }

  /** `seen` is the state the sender made the command from. The answer lists what was added. */
  run(command: unknown, seen: number, by: Context["by"], files?: SourceFiles): Outcome<readonly string[]> {
    const { number, design } = this.#state;
    if (seen !== number) return refuse({ code: "changed", state: number });
    const outcome = apply(design, command, { ...this.context, by });
    if (!outcome.ok) return outcome;
    const next = this.#sources.prepare(this.#earlier, this.#current, outcome.value.design, files);
    if (!next.ok) return next;
    if (by === "agent") {
      const previous = new Map(design.steps.map((step) => [step.id, step]));
      for (const step of next.value.design.steps) {
        const old = previous.get(step.id);
        if (old && old !== step) this.#agentEdited.add(step);
      }
    }
    this.#earlier = [...this.#earlier, this.#current];
    this.#undone = [];
    this.#show(next.value);
    return accept(outcome.value.added);
  }

  undo() {
    const previous = this.#earlier.at(-1);
    if (!previous) return;
    this.#earlier = this.#earlier.slice(0, -1);
    this.#undone = [...this.#undone, this.#current];
    this.#show(previous);
  }

  redo() {
    const next = this.#undone.at(-1);
    if (!next) return;
    this.#undone = this.#undone.slice(0, -1);
    this.#earlier = [...this.#earlier, this.#current];
    this.#show(next);
  }

  #show(revision: Revision) {
    this.#current = revision;
    const agentEdited = revision.design.steps.filter((step) => this.#agentEdited.has(step)).map(({ id }) => id);
    this.#state = {
      number: this.#state.number + 1,
      design: revision.design,
      ...(agentEdited.length && { agentEdited }),
    };
  }
}
