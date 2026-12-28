import { digestOf, type Result } from "@prism3d/shared/cad/result";
import type { BuildStep } from "../build/build-step";
import { type Design, EMPTY_DESIGN, randomId } from "../design/design";
import { writeDesign } from "../design/document";
import type { Outcome } from "../design/refusal";
import type { StepTypes } from "../design/step-types";
import type { keepDraft } from "../drafts/drafts";
import type { Engine } from "../engine/engine";
import { type Files, readPackage } from "../package/package";
import { DesignSession, type Snapshot, type View } from "../session/session";
import { Keeper, type Kept, type Place } from "./keeper";

/** A step or a change of size, made from the state numbered `seen`. `id` pairs it with its answer. */
export interface Change {
  readonly type: "run";
  readonly id: number;
  readonly command: unknown;
  readonly seen: number;
}

/** Where to keep its changes in this browser. `isChanged` when it has some already. */
interface Keeping {
  readonly place?: Place | undefined;
  readonly isChanged?: boolean;
}

export type ToWorker =
  | ({ readonly type: "open"; readonly design: Design } & Keeping)
  /** A `.cad` file. It is copied only when it is read. `design` is what it has become since, when it was changed. */
  | ({ readonly type: "read"; readonly file: Blob; readonly design?: Design | undefined } & Keeping)
  | Change
  | { readonly type: "undo" | "redo" | "retry" }
  /** Answered with `closed` once every change is kept. */
  | { readonly type: "close" };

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
  /** Set once the design has changes that are kept in this browser. */
  readonly kept?: Kept | undefined;
}

/** Why a file was not opened. `failed` is a fault of CAD and not of the file. */
export type Refused = "damaged" | "not-a-design" | "too-large" | "failed";

export type FromWorker =
  | { readonly type: "shown"; readonly shown: Shown }
  | { readonly type: "refused"; readonly reason: Refused }
  | { readonly type: "closed" }
  | { readonly type: "answer"; readonly id: number; readonly outcome: Outcome<readonly string[]> };

export interface WorkerSideOptions {
  readonly types: StepTypes<BuildStep>;
  readonly start: () => Promise<Engine>;
  readonly keep: typeof keepDraft;
  readonly send: (message: FromWorker) => void;
  readonly onFault: (error: unknown) => void;
}

type Saved = Pick<Shown, "view" | "unavailable">;

/** What came with the design. */
interface Given extends Keeping {
  readonly saved?: Saved;
  readonly result?: Result | undefined;
  readonly files?: Files;
}

const digestOfDesign = (design: Design) => digestOf(new TextEncoder().encode(writeDesign(design)));

const resultOf = (view: View, design: Design): Result => ({
  design: digestOfDesign(design),
  bodies: view.bodies.map(({ id, drawing }) => ({ id, mesh: drawing.mesh })),
});

function shown({ view, ...rest }: Snapshot, saved: Saved): Shown {
  return { ...rest, ...saved, ...(view && { view: { number: view.number, bodies: view.bodies.map(({ id }) => id) } }) };
}

/** Holds the open design in its worker, does what the page asks and tells it what to show. */
export class WorkerSide {
  #session: DesignSession | undefined;
  #keeper: Keeper | undefined;

  constructor(private readonly options: WorkerSideOptions) {}

  receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message.design, message);
    if (message.type === "read") return void this.#read(message);
    if (message.type === "close") return void this.#close();
    const session = this.#session;
    if (!session) throw new Error(`${message.type} came before a design was opened`);
    if (message.type !== "run") return session[message.type]();
    const { id, command, seen } = message;
    this.options.send({ type: "answer", id, outcome: session.run(command, seen, "person") });
  }

  async #close() {
    this.#session?.close();
    await this.#keeper?.finished;
    this.options.send({ type: "closed" });
  }

  async #read({ file, design: changed, ...keeping }: Extract<ToWorker, { type: "read" }>) {
    const { types, send, onFault } = this.options;
    try {
      const read = await readPackage(file, types);
      if (read.status !== "ready" && read.status !== "newer") return send({ type: "refused", reason: read.status });
      const bodies = read.result?.bodies.map(({ id }) => id);
      const view = bodies && { number: read.isCurrent && !changed ? 1 : 0, bodies };
      if (read.status === "ready") {
        const { design, unavailable, result, files } = read;
        const saved = { view, unavailable: unavailable.length ? unavailable : undefined };
        return this.#open(changed ?? design, { ...keeping, saved, result, files });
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

  #open(design: Design, { saved = {}, ...given }: Given) {
    const { send, keep, onFault, ...options } = this.options;
    const session = new DesignSession({ ...options, onFault, design, newId: randomId });
    this.#session = session;
    let kept: Kept | undefined;
    const tell = () => send({ type: "shown", shown: { ...shown(session.snapshot, saved), kept } });
    const { place } = given;
    if (place) {
      const update = (now: Kept) => {
        kept = now;
        tell();
      };
      this.#keeper = new Keeper({ place, keep, onFault, tell: update });
      this.#keepChanges(session, this.#keeper, given);
    }
    session.subscribe(tell);
    tell();
  }

  /** The design is kept as soon as it changes, and again with its shapes when they are built. */
  #keepChanges(session: DesignSession, keeper: Keeper, { isChanged = false, result, files }: Given) {
    let last = result;
    let { view, state } = session.snapshot;
    let wasBuilding = isChanged;
    const look = () => {
      const now = session.snapshot;
      // A view is published only while the design it was built from is the newest.
      if (now.view && now.view !== view) last = resultOf(now.view, now.state.design);
      const isNew = now.state !== state || now.isBuilding !== wasBuilding;
      ({ view, state } = now);
      wasBuilding = now.isBuilding;
      if (!isNew || (now.state.number === 1 && !isChanged)) return;
      keeper.keep({ design: now.state.design, result: now.isBuilding ? undefined : last, ...(files && { files }) });
    };
    session.subscribe(look);
    if (isChanged) keeper.keep({ design: state.design, ...(files && { files }) });
  }
}
