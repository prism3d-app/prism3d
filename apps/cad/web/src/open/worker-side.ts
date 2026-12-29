import type { Result } from "@prism3d/shared/cad/result";
import type { BuildStep } from "../build/build-step";
import { CUT_UNAVAILABLE } from "../build/cut-preview";
import { type Design, EMPTY_DESIGN, randomId } from "../design/design";
import type { StepTypes } from "../design/step-types";
import type { discardSaved, keepDraft } from "../drafts/drafts";
import type { Engine } from "../engine/engine";
import { type Files, type PackageContent, type ReadPackage, readPackage, writePackage } from "../package/package";
import { DesignSession, type Snapshot } from "../session/session";
import { followChanges } from "./changes";
import { cutDrawing } from "./cut-preview";
import { type Drawn, DrawPublication, drawnBody, standaloneDrawing } from "./drawing";
import { Keeper, type Kept } from "./keeper";
import type { FromWorker, Keeping, SeparateDrawing, Shown, ToWorker } from "./worker-messages";

export type { FromWorker, Refused, Shown, ToWorker } from "./worker-messages";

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

const viewOf = ({ result, isCurrent }: Pick<Ready, "result" | "isCurrent">, number: number): Shown["view"] =>
  result && { number: isCurrent ? number : 0, bodies: result.bodies.map(({ id }) => id) };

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
    if (message.type === "measure") return this.#measure(message);
    if (message.type === "preview-extrude") return this.#previewExtrude(message);
    if (message.type === "preview-cut") return this.#previewCut(message);
    if (message.type === "prepare-face-repair") return this.#prepareFaceRepair(message.id, message.seen);
    if (message.type === "replace-face") return this.#replaceFace(message);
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

  #measure({ id, seen, picks }: Extract<ToWorker, { type: "measure" }>) {
    const { send, onFault } = this.options;
    let measurement: ReturnType<DesignSession["measure"]>;
    try {
      measurement = this.#session?.measure(seen, picks);
    } catch (error) {
      onFault(error);
    }
    send({ type: "measured", id, measurement });
  }

  #prepareFaceRepair(id: number, seen: number) {
    this.#sendDrawing("face-repair-drawn", id, () => {
      const bodies = this.#session?.prepareFaceRepair(seen);
      return bodies && standaloneDrawing(bodies.map(drawnBody));
    });
  }

  #previewExtrude({ id, seen, input }: Extract<ToWorker, { type: "preview-extrude" }>) {
    this.#sendDrawing("extrude-preview-drawn", id, () => {
      const body = this.#session?.previewExtrude(seen, input);
      return body && standaloneDrawing([body]);
    });
  }

  #previewCut({ id, seen, input, editing }: Extract<ToWorker, { type: "preview-cut" }>) {
    const { send, onFault } = this.options;
    try {
      const result = this.#session?.previewCut(seen, input, editing);
      const preview = result?.status === "ready" ? cutDrawing(result.bodies) : result;
      send({ type: "cut-preview-drawn", id, preview });
    } catch (error) {
      onFault(error);
      send({ type: "cut-preview-drawn", id, preview: CUT_UNAVAILABLE });
    }
  }

  #sendDrawing(type: SeparateDrawing["type"], id: number, draw: () => Drawn | undefined) {
    const { send, onFault } = this.options;
    try {
      send({ type, id, drawing: draw() });
    } catch (error) {
      onFault(error);
      send({ type, id, drawing: { type: "drawn", status: "unavailable" } });
    }
  }

  #replaceFace({ id, seen, part }: Extract<ToWorker, { type: "replace-face" }>) {
    const answer = { type: "answer", id } as const;
    try {
      this.options.send({ ...answer, outcome: this.#session?.replaceFace(seen, part) });
    } catch (error) {
      this.options.onFault(error);
      this.options.send(answer);
    }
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
      else if (read.status === "newer") this.#showNewer(read, message.number ?? 1);
      else send({ type: "refused", reason: read.status });
    } catch (error) {
      onFault(error);
      send({ type: "refused", reason: "failed" });
    }
  }

  #openRead(read: Ready, { design: changed, place, isChanged, number = 1 }: Extract<ToWorker, { type: "read" }>) {
    const { design, unavailable, result, files } = read;
    // A replacement worker reads the file again, but its saved mesh can be older than the current drawing.
    if (result && !changed) this.#draw(result.bodies);
    const view = viewOf({ result, isCurrent: read.isCurrent && !changed }, number);
    const saved = { view, unavailable: unavailable.length ? unavailable : undefined };
    this.#open(changed ?? design, { place, isChanged, number, saved, result, files });
  }

  #showNewer(read: Extract<ReadPackage, { status: "newer" }>, number: number) {
    if (read.result) this.#draw(read.result.bodies);
    const nothing = { canUndo: false, canRedo: false, isBuilding: false, isPaused: false, failures: new Map() };
    this.options.send({
      type: "shown",
      shown: { ...nothing, state: { number, design: EMPTY_DESIGN }, view: viewOf(read, number), unavailable: [] },
    });
  }

  #open(design: Design, { saved = {}, ...given }: Given) {
    const { send, keep, discard, onFault, ...options } = this.options;
    const session = new DesignSession({
      ...options,
      onFault,
      design,
      number: given.number,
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
        this.#draw(view.bodies.map(drawnBody));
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

  #draw = (bodies: Parameters<DrawPublication["publish"]>[0]) => this.#drawing.publish(bodies, this.options);
}
