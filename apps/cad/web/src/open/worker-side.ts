import type { BuildStep } from "../build/build-step";
import { type Design, EMPTY_DESIGN, randomId } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { StepTypes } from "../design/step-types";
import type { Engine } from "../engine/engine";
import { readPackage } from "../package/package";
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
  /** A `.cad` file. It is copied only when it is read. */
  | { readonly type: "read"; readonly file: Blob }
  | Change
  | { readonly type: "undo" | "redo" | "retry" };

/** What the page shows. The shapes stay in the worker: sending them with every update would be slow. */
export interface Shown extends Omit<Snapshot, "view"> {
  /**
   * The bodies of the last good result, and the state it was built from. Until there is one, they are from the result
   * saved in the file, and the number is 0 when that is older than the design.
   */
  readonly view?: { readonly number: number; readonly bodies: readonly string[] } | undefined;
  /**
   * Set when the design can be viewed but not changed: the steps this version cannot run. Empty when the whole file has
   * a newer format, and then `state` has nothing of the design.
   */
  readonly unavailable?: readonly string[] | undefined;
}

/** Why a file was not opened. `failed` is a fault of CAD and not of the file. */
export type Refused = "damaged" | "not-a-design" | "too-large" | "failed";

/** The file that is opening, or that could not be opened when there is a reason. */
export interface FileStatus {
  readonly name: string;
  readonly reason?: Refused;
}

export type FromWorker =
  | { readonly type: "shown"; readonly shown: Shown }
  | { readonly type: "refused"; readonly reason: Refused }
  | { readonly type: "answer"; readonly id: number; readonly outcome: Outcome<readonly string[]> };

export interface WorkerSideOptions {
  readonly types: StepTypes<BuildStep>;
  readonly start: () => Promise<Engine>;
  readonly send: (message: FromWorker) => void;
  readonly onFault: (error: unknown) => void;
}

type Saved = Pick<Shown, "view" | "unavailable">;

function shown({ view, ...rest }: Snapshot, saved: Saved): Shown {
  return { ...rest, ...saved, ...(view && { view: { number: view.number, bodies: view.bodies.map(({ id }) => id) } }) };
}

/** Holds the open design in its worker, does what the page asks and tells it what to show. */
export class WorkerSide {
  #session: DesignSession | undefined;

  constructor(private readonly options: WorkerSideOptions) {}

  receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message.design);
    if (message.type === "read") return void this.#read(message.file);
    const session = this.#session;
    if (!session) throw new Error(`${message.type} came before a design was opened`);
    if (message.type !== "run") return session[message.type]();
    const { id, command, seen } = message;
    this.options.send({ type: "answer", id, outcome: session.run(command, seen, "person") });
  }

  async #read(file: Blob) {
    const { types, send, onFault } = this.options;
    try {
      const read = await readPackage(file, types);
      if (read.status !== "ready" && read.status !== "newer") return send({ type: "refused", reason: read.status });
      const bodies = read.result?.bodies.map(({ id }) => id);
      const view = bodies && { number: read.isCurrent ? 1 : 0, bodies };
      if (read.status === "ready") {
        const { design, unavailable } = read;
        return this.#open(design, { view, unavailable: unavailable.length ? unavailable : undefined });
      }
      const nothing = { canUndo: false, canRedo: false, isBuilding: false, failures: new Map() };
      send({
        type: "shown",
        shown: { ...nothing, state: { number: 1, design: EMPTY_DESIGN }, view, unavailable: [] },
      });
    } catch (error) {
      onFault(error);
      send({ type: "refused", reason: "failed" });
    }
  }

  #open(design: Design, saved: Saved = {}) {
    const { send, ...options } = this.options;
    const session = new DesignSession({ ...options, design, newId: randomId });
    this.#session = session;
    const tell = () => send({ type: "shown", shown: shown(session.snapshot, saved) });
    session.subscribe(tell);
    tell();
  }
}
