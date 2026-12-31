import { preparedAnswer } from "./prepared-plate";
import type { FromWorker, ToWorker } from "./worker-side";

type Reply = Exclude<FromWorker, { type: "opened" }>;
type Identified = Exclude<ToWorker, { type: "open" }>;
type WithoutId<T> = T extends { readonly id: number } ? Omit<T, "id"> : never;
type PreparationType = { type: "snapshot" | "prepare-plate" | "write-editable" };
type Preparation = WithoutId<Extract<Identified, PreparationType>>;
type Page = WithoutId<Exclude<Identified, PreparationType>>;

// One foreground browser slice and one foreground server slice may wait for an obsolete worker read.
const MAX_WAITING_PREPARATIONS = 2;

export class ModelRequests {
  #next = 0;
  readonly #replies = new Map<number, (reply?: Reply) => void>();
  readonly #waiting = new Set<() => void>();
  #preparing = false;

  constructor(
    private readonly worker: () => Pick<Worker, "postMessage"> | undefined,
    private readonly failed: (error: unknown) => void,
  ) {}

  page(message: Page) {
    return this.#send(message);
  }

  #send(message: Page | Preparation) {
    const worker = this.worker();
    if (!worker) return;
    const id = ++this.#next;
    return new Promise<Reply | undefined>((resolve) => {
      this.#replies.set(id, resolve);
      try {
        worker.postMessage({ ...message, id } satisfies Identified);
      } catch (error) {
        this.failed(error);
      }
    });
  }

  receive(reply: Reply) {
    this.#replies.get(reply.id)?.(reply);
    this.#replies.delete(reply.id);
  }

  async native(plate: number, revision: AbortSignal, cancel?: AbortSignal) {
    const answer = await this.prepare({ type: "prepare-plate", plate }, revision, cancel);
    return answer?.type === "prepare-plate" ? preparedAnswer(answer.result) : undefined;
  }

  prepare(message: Preparation, revision: AbortSignal, cancel?: AbortSignal) {
    const signal = cancel ? AbortSignal.any([revision, cancel]) : revision;
    if (signal.aborted) return;
    if (!this.#preparing) return this.#prepare(message);
    if (this.#waiting.size === MAX_WAITING_PREPARATIONS) return;
    // Do not clone queued inputs into the worker. Cancelled requests leave the queue immediately.
    return new Promise<Reply | undefined>((resolve) => {
      const cancel = () => {
        this.#waiting.delete(start);
        resolve(undefined);
      };
      const start = () => {
        this.#waiting.delete(start);
        signal.removeEventListener("abort", cancel);
        resolve(this.#prepare(message));
      };
      this.#waiting.add(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  async #prepare(message: Preparation) {
    // Both paths can allocate large buffers. Only the wire reply (or worker termination) frees the slot.
    this.#preparing = true;
    try {
      return await this.#send(message);
    } finally {
      this.#preparing = false;
      this.#waiting.values().next().value?.();
    }
  }

  stopped() {
    for (const resolve of this.#replies.values()) resolve();
    this.#replies.clear();
  }
}
