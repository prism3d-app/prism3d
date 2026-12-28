import type { Drawn } from "./drawing";
import { Requests } from "./requests";
import type { DesignWorker } from "./start-worker";
import type { Answer, FromWorker, ToWorker } from "./worker-messages";

export type WorkerNote = Exclude<FromWorker, { type: "face-repair-drawn" }>;
type ChangeRequest = Extract<ToWorker, { type: "run" | "undo" | "redo" | "replace-face" }>;

/** Request replies belong to one worker, not to the next one that opens the design. */
export class OpenWorker {
  readonly #changes = new Requests<Answer>();
  readonly #files = new Requests<Blob>();
  readonly #repairs = new Requests<Drawn>();

  constructor(
    private readonly worker: DesignWorker,
    tell: (note: WorkerNote) => void,
    fail: () => void,
  ) {
    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === "face-repair-drawn") return this.#repairs.answer(data.id, data.drawing);
      if (data.type === "packed") this.#files.answer(data.id, data.file);
      if (data.type === "answer") this.#changes.answer(data.id, data.outcome);
      tell(data);
    });
    worker.addEventListener("error", fail);
  }

  get isChanging() {
    return this.#changes.isWaiting;
  }

  send = (message: ToWorker) => this.worker.postMessage(message);

  change(message: (id: number) => ChangeRequest) {
    return this.#changes.ask((id) => this.send(message(id)));
  }

  pack() {
    return this.#files.ask((id) => this.send({ type: "pack", id }));
  }

  prepareFaceRepair(seen: number) {
    return this.#repairs.ask((id) => this.send({ type: "prepare-face-repair", id, seen }));
  }

  dropAnswers() {
    this.#changes.drop();
    this.#files.drop();
    this.#repairs.drop();
  }

  end() {
    this.worker.terminate();
    this.dropAnswers();
  }
}
