import type { BuildStep } from "../build/build-step";
import { type Design, randomId } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { StepTypes } from "../design/step-types";
import type { Engine } from "../engine/engine";
import { DesignSession, type Snapshot } from "../session/session";

/** A step or a change of size, made from the state numbered `seen`. `id` pairs it with its answer. */
export interface Change {
  readonly type: "run";
  readonly id: number;
  readonly command: unknown;
  readonly seen: number;
}

export type ToWorker =
  | { readonly type: "open"; readonly design: Design }
  | Change
  | { readonly type: "undo" | "redo" | "retry" };

/** What the page shows. The shapes stay in the worker: sending them with every update would be slow. */
export interface Shown extends Omit<Snapshot, "view"> {
  /** The bodies of the last good result, and the state it was built from. */
  readonly view?: { readonly number: number; readonly bodies: readonly string[] } | undefined;
}

export type FromWorker =
  | { readonly type: "shown"; readonly shown: Shown }
  | { readonly type: "answer"; readonly id: number; readonly outcome: Outcome<readonly string[]> };

export interface WorkerSideOptions {
  readonly types: StepTypes<BuildStep>;
  readonly start: () => Promise<Engine>;
  readonly send: (message: FromWorker) => void;
  readonly onFault: (error: unknown) => void;
}

function shown({ view, ...rest }: Snapshot): Shown {
  return { ...rest, view: view && { number: view.number, bodies: view.bodies.map(({ id }) => id) } };
}

/** Holds the open design in its worker, does what the page asks and tells it what to show. */
export class WorkerSide {
  #session: DesignSession | undefined;

  constructor(private readonly options: WorkerSideOptions) {}

  receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message.design);
    const session = this.#session;
    if (!session) throw new Error(`${message.type} came before a design was opened`);
    if (message.type !== "run") return session[message.type]();
    const { id, command, seen } = message;
    this.options.send({ type: "answer", id, outcome: session.run(command, seen, "person") });
  }

  #open(design: Design) {
    const { send, ...options } = this.options;
    const session = new DesignSession({ ...options, design, newId: randomId });
    this.#session = session;
    const tell = () => send({ type: "shown", shown: shown(session.snapshot) });
    session.subscribe(tell);
    tell();
  }
}
