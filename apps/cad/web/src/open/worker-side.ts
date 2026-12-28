import type { Result } from "@prism3d/shared/cad/result";
import type { BuildStep } from "../build/build-step";
import { type Design, EMPTY_DESIGN, randomId } from "../design/design";
import type { Outcome } from "../design/refusal";
import type { StepTypes } from "../design/step-types";
import type { discardSaved, keepDraft } from "../drafts/drafts";
import type { Engine } from "../engine/engine";
import { type Files, type PackageContent, type ReadPackage, readPackage, writePackage } from "../package/package";
import { DesignSession, type Snapshot } from "../session/session";
import { followChanges } from "./changes";
import { type Drawn, DrawPublication } from "./drawing";
import { Keeper, type Kept, type Place } from "./keeper";
import type { SavedDesign } from "./saved-design";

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
  readonly isChanged?: boolean | undefined;
}

export type ToWorker =
  | ({ readonly type: "open"; readonly design: Design } & Keeping)
  /** A `.cad` file. It is copied only when it is read. `design` is what it has become since, when it was changed. */
  | ({ readonly type: "read"; readonly file: Blob; readonly design?: Design | undefined } & Keeping)
  | Change
  | { readonly type: "undo" | "redo"; readonly id: number }
  | { readonly type: "pause" }
  | { readonly type: "retry" }
  /** Answered with `packed`, once what is building is built. */
  | { readonly type: "pack"; readonly id: number }
  /** The state with this number is that revision. The design is let go of unless the design has changed since. */
  | { readonly type: "saved"; readonly number: number; readonly name: string; readonly revision: SavedDesign }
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
  /** The step that is being built. */
  readonly step?: string | undefined;
  /** Set once the design has changes that are kept in this browser. */
  readonly kept?: Kept | undefined;
  /** The ID of the unsaved design that they are kept as. It changes when another tab has changed that design too. */
  readonly draft?: string | undefined;
}

/** Why a file was not opened. `failed` is a fault of CAD and not of the file. */
export type Refused = "damaged" | "not-a-design" | "too-large" | "failed";

export type FromWorker =
  | { readonly type: "shown"; readonly shown: Shown }
  | Drawn
  /** Only this is different: the step that is being built, or that the design is no longer kept in this browser. */
  | { readonly type: "changed"; readonly change: Pick<Shown, "step"> | Pick<Shown, "kept"> }
  | { readonly type: "refused"; readonly reason: Refused }
  | { readonly type: "closed" }
  /** The `.cad` file of the state with that number. Without a file it is too large, or it could not be written. */
  | { readonly type: "packed"; readonly id: number; readonly number: number; readonly file?: Blob | undefined }
  /** An undo or redo has no outcome. */
  | { readonly type: "answer"; readonly id: number; readonly outcome?: Outcome<readonly string[]> | undefined };

export interface WorkerSideOptions {
  readonly types: StepTypes<BuildStep>;
  readonly start: () => Promise<Engine>;
  readonly keep: typeof keepDraft;
  readonly discard: typeof discardSaved;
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

type Ready = Extract<ReadPackage, { status: "ready" }>;

const viewOf = ({ result, isCurrent }: Pick<Ready, "result" | "isCurrent">): Shown["view"] =>
  result && { number: isCurrent ? 1 : 0, bodies: result.bodies.map(({ id }) => id) };

function shown({ view, ...rest }: Snapshot, saved: Saved): Shown {
  return { ...rest, ...saved, ...(view && { view: { number: view.number, bodies: view.bodies.map(({ id }) => id) } }) };
}

/** Settles when nothing is building. A design that is closed first is never built. */
function built(session: DesignSession) {
  return new Promise<void>((resolve) => {
    const look = () => {
      if (session.snapshot.isBuilding) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = session.subscribe(look);
    look();
  });
}

/** Holds the open design in its worker, does what the page asks and tells it what to show. */
export class WorkerSide {
  #session: DesignSession | undefined;
  #keeper: Keeper | undefined;
  #content: (() => PackageContent) | undefined;
  #keeping: Pick<Shown, "kept" | "draft"> = {};
  #step: string | undefined;
  readonly #drawing = new DrawPublication();

  constructor(private readonly options: WorkerSideOptions) {}

  receive(message: ToWorker) {
    if (message.type === "open") return this.#open(message.design, message);
    if (message.type === "read") return void this.#read(message);
    if (message.type === "close") return void this.#close();
    // A file that is still being read has nothing to stop.
    if (message.type === "pause") return this.#session?.pause();
    const session = this.#session;
    if (!session) throw new Error(`${message.type} came before a design was opened`);
    if (message.type === "retry") return session.retry();
    if (message.type === "pack") return void this.#pack(session, message.id);
    if (message.type === "saved") return void this.#release(session, message);
    const answer = { type: "answer", id: message.id } as const;
    if (message.type === "run") {
      return this.options.send({ ...answer, outcome: session.run(message.command, message.seen, "person") });
    }
    session[message.type]();
    this.options.send(answer);
  }

  async #close() {
    this.#session?.close();
    await this.#keeper?.finished;
    this.options.send({ type: "closed" });
  }

  async #pack(session: DesignSession, id: number) {
    await built(session);
    const { number } = session.snapshot.state;
    let file: Blob | undefined;
    try {
      file = this.#content && (await writePackage(this.#content()));
    } catch (error) {
      this.options.onFault(error);
    }
    this.options.send({ type: "packed", id, number, file });
  }

  async #release(session: DesignSession, { number, name, revision }: Extract<ToWorker, { type: "saved" }>) {
    this.#keeper?.follow(name, revision);
    const isChanged = () => session.snapshot.state.number !== number;
    // What is in the browser still belongs to the revision before it.
    if (isChanged()) return this.#content && this.#keeper?.keep(this.#content());
    await this.#keeper?.discard();
    // A change in the meantime has been kept again, or is about to be.
    if (isChanged()) return;
    this.#keeping = {};
    this.options.send({ type: "changed", change: { kept: undefined } });
  }

  async #read(message: Extract<ToWorker, { type: "read" }>) {
    const { types, send, onFault } = this.options;
    try {
      const read = await readPackage(message.file, types);
      if (read.status === "ready") this.#openRead(read, message);
      else if (read.status === "newer") this.#showNewer(read);
      else send({ type: "refused", reason: read.status });
    } catch (error) {
      onFault(error);
      send({ type: "refused", reason: "failed" });
    }
  }

  #openRead(read: Ready, { design: changed, place, isChanged }: Extract<ToWorker, { type: "read" }>) {
    const { design, unavailable, result, files } = read;
    // A replacement worker reads the file again, but its saved mesh can be older than the current drawing.
    if (result && !changed) this.#draw(result.bodies);
    const view = viewOf({ result, isCurrent: read.isCurrent && !changed });
    const saved = { view, unavailable: unavailable.length ? unavailable : undefined };
    this.#open(changed ?? design, { place, isChanged, saved, result, files });
  }

  #showNewer(read: Extract<ReadPackage, { status: "newer" }>) {
    if (read.result) this.#draw(read.result.bodies);
    const nothing = { canUndo: false, canRedo: false, isBuilding: false, isPaused: false, failures: new Map() };
    this.options.send({
      type: "shown",
      shown: { ...nothing, state: { number: 1, design: EMPTY_DESIGN }, view: viewOf(read), unavailable: [] },
    });
  }

  #open(design: Design, { saved = {}, ...given }: Given) {
    const { send, keep, discard, onFault, ...options } = this.options;
    const session = new DesignSession({
      ...options,
      onFault,
      design,
      newId: randomId,
      onStep: (step) => {
        this.#step = step;
        send({ type: "changed", change: { step } });
      },
    });
    this.#session = session;
    let prior = session.snapshot.view;
    const tell = () => {
      const { view } = session.snapshot;
      if (view && view !== prior) {
        prior = view;
        this.#draw(view.bodies.map(({ id, drawing }) => ({ id, mesh: drawing.mesh })));
      }
      if (!session.snapshot.isBuilding) this.#step = undefined;
      send({ type: "shown", shown: { ...shown(session.snapshot, saved), step: this.#step, ...this.#keeping } });
    };
    const { place } = given;
    if (place) {
      const update = (kept: Kept, draft: string) => {
        this.#keeping = { kept, draft };
        tell();
      };
      this.#keeper = new Keeper({ place, keep, discard, onFault, tell: update });
      this.#content = followChanges(session, this.#keeper, given);
    }
    session.subscribe(tell);
    tell();
  }

  #draw(bodies: Result["bodies"]) {
    const message = this.#drawing.next(bodies);
    // The buffers also back draft persistence and saving. postMessage clones rather than detaches them.
    if (message) this.options.send(message);
  }
}
