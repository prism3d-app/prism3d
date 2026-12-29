import { readStepExchange } from "@prism3d/shared/cad/kernel";
import { digestOf, type Result } from "@prism3d/shared/cad/result";
import type { BuildStep } from "../build/build-step";
import { type Design, EMPTY_DESIGN, randomId } from "../design/design";
import type { StepTypes } from "../design/step-types";
import type { discardSaved, keepDraft } from "../drafts/drafts";
import type { Engine, InspectedStep } from "../engine/engine";
import { type Files, type PackageContent, type ReadPackage, readPackage, writePackage } from "../package/package";
import { DesignSession, type Snapshot } from "../session/session";
import { stepDesign } from "../step/import-step";
import { followChanges } from "./changes";
import { type Drawn, DrawPublication, drawnBody, standaloneDrawing } from "./drawing";
import { Keeper, type Kept } from "./keeper";
import type { FromWorker, Keeping, SeparateDrawing, Shown, StepRefused, ToWorker } from "./worker-messages";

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
  readonly engine?: Engine;
}

type Ready = Extract<ReadPackage, { status: "ready" }>;
type StepRead = Extract<ToWorker, { type: "inspect-step" | "restore-step" }>;

function stepRefusal({ status }: Exclude<InspectedStep, { status: "ready" }>): StepRefused {
  return status === "capacity" ? "too-large" : status === "invalid-solid" ? "damaged" : status;
}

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
  #closed = false;
  #inspected: (ReturnType<typeof stepDesign> & { readonly engine: Engine }) | undefined;
  readonly #drawing = new DrawPublication();

  constructor(private readonly options: WorkerSideOptions) {}

  receive(message: ToWorker) {
    switch (message.type) {
      case "open":
        return this.#open(message.design, message);
      case "inspect-step":
      case "restore-step":
        return void this.#readStep(message);
      case "open-step":
        return this.#acceptStep(message);
      case "read":
        return void this.#read(message);
      case "close":
        return void this.#close();
      // A file that is still being read has nothing to stop.
      case "pause":
        return this.#session?.pause();
      default:
        return this.#edit(message);
    }
  }

  #edit(
    message: Exclude<
      ToWorker,
      { type: "open" | "inspect-step" | "restore-step" | "open-step" | "read" | "close" | "pause" }
    >,
  ) {
    const session = this.#session;
    if (message.type === "measure") return this.#measure(message);
    if (message.type === "preview-extrude") return this.#previewExtrude(message);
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

  #acceptStep({ place }: Extract<ToWorker, { type: "open-step" }>) {
    const inspected = this.#inspected;
    if (this.#closed || !inspected) return;
    this.#inspected = undefined;
    this.#open(inspected.design, { ...inspected, place, isChanged: true });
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
    this.#closed = true;
    this.#inspected = undefined;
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
      if (this.#closed) return;
      if (read.status === "ready") this.#openRead(read, message);
      else if (read.status === "newer") this.#showNewer(read, message.number ?? 1);
      else send({ type: "refused", reason: read.status });
    } catch (error) {
      if (this.#closed) return;
      onFault(error);
      send({ type: "refused", reason: "failed" });
    }
  }

  async #readStep(message: StepRead) {
    const { send, onFault, start } = this.options;
    try {
      const read = await readStepExchange(message.file, {}, async (exchange) => {
        if (message.type === "restore-step") return { status: "restore" as const, source: exchange.source };
        if (this.#closed) return { status: "closed" as const };
        const engine = await start();
        if (this.#closed) return { status: "closed" as const };
        const inspected = engine.inspectStep(exchange);
        return inspected.status === "ready" ? { ...inspected, source: exchange.source, engine } : inspected;
      });
      if (this.#closed || read.status === "closed") return;
      if (read.status === "restore" && message.type === "restore-step") {
        const files = new Map([[digestOf(read.source), read.source]]);
        return this.#open(message.design, { ...message, files });
      }
      if (read.status === "ready" && message.type === "inspect-step") {
        const seed = stepDesign(read.source, message.name, read.inspection);
        this.#inspected = { ...seed, engine: read.engine };
        // A replacement worker must never reopen a path on disk. A Blob of the
        // inspected bytes is independent of the browser picker’s original file.
        return send({
          type: "step-inspected",
          inspection: read.inspection,
          design: seed.design,
          source: new Blob([read.source]),
        });
      }
      if (read.status !== "restore" && read.status !== "ready") this.#stepFailed(message, stepRefusal(read));
    } catch (error) {
      if (this.#closed) return;
      onFault(error);
      this.#stepFailed(message, "failed");
    }
  }

  #stepFailed(message: StepRead, reason: StepRefused) {
    if (message.type === "inspect-step") return this.options.send({ type: "step-refused", reason });
    this.options.send({ type: "refused", reason: reason === "too-large" ? reason : "damaged" });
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

  #open(design: Design, { saved = {}, engine, ...given }: Given) {
    const { send, keep, discard, onFault, ...options } = this.options;
    let inspected = engine;
    const session = new DesignSession({
      ...options,
      start: () => {
        const first = inspected;
        inspected = undefined;
        return first ? Promise.resolve(first) : options.start();
      },
      onFault,
      design,
      files: given.files,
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
    }
    this.#content = followChanges(session, this.#keeper, given);
    session.subscribe(tell);
    tell();
  }

  #draw = (bodies: Parameters<DrawPublication["publish"]>[0]) => this.#drawing.publish(bodies, this.options);
}
