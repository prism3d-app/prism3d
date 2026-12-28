import { apply } from "./apply";
import type { Context } from "./change";
import type { Design } from "./design";
import { accept, type Outcome, refuse } from "./refusal";

export interface DesignState {
  /** Grows with every change, undo and redo included, so that no two states share a number. */
  readonly number: number;
  readonly design: Design;
}

/** The one history of an open design, for the person and the agent. It lasts as long as the session. */
export class DesignHistory {
  #state: DesignState;
  #undone: readonly Design[] = [];
  #earlier: readonly Design[] = [];

  constructor(
    design: Design,
    private readonly context: Omit<Context, "by">,
    number = 1,
  ) {
    this.#state = { number, design };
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
  run(command: unknown, seen: number, by: Context["by"]): Outcome<readonly string[]> {
    const { number, design } = this.#state;
    if (seen !== number) return refuse({ code: "changed", state: number });
    const outcome = apply(design, command, { ...this.context, by });
    if (!outcome.ok) return outcome;
    this.#earlier = [...this.#earlier, design];
    this.#undone = [];
    this.#show(outcome.value.design);
    return accept(outcome.value.added);
  }

  undo() {
    const design = this.#earlier.at(-1);
    if (!design) return;
    this.#earlier = this.#earlier.slice(0, -1);
    this.#undone = [...this.#undone, this.#state.design];
    this.#show(design);
  }

  redo() {
    const design = this.#undone.at(-1);
    if (!design) return;
    this.#undone = this.#undone.slice(0, -1);
    this.#earlier = [...this.#earlier, this.#state.design];
    this.#show(design);
  }

  #show(design: Design) {
    this.#state = { number: this.#state.number + 1, design };
  }
}
