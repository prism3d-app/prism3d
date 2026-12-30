import type { OpenModel } from "../open/open-model";
import type { PlatePlans } from "../open/plate-plans";
import type { describeLocal, LocalJob, LocalSlice } from "./plate";

type Entry = Extract<Awaited<ReturnType<typeof describeLocal>>, { status: "ready" }>;
type Options = Omit<LocalJob, "cancel" | "onEvent">;
type Reply = Awaited<ReturnType<Entry["slice"]>>;
type Running = { readonly status: "running"; readonly percent: number | null };
type State = Running | Exclude<Reply, LocalSlice> | { readonly status: "idle" } | { readonly status: "complete" };

interface Attempt {
  readonly plate: number;
  readonly cancel: AbortController;
  readonly watch: AbortController;
  value: Running | Reply;
}

class LocalJobs {
  readonly #listeners = new Set<() => void>();
  readonly #plates = new Map<number, Attempt>();
  #active: Attempt | undefined;

  constructor(private readonly plans: PlatePlans) {}

  subscribe(changed: () => void) {
    this.#listeners.add(changed);
    return () => this.#listeners.delete(changed);
  }

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  get busy() {
    return this.#active !== undefined;
  }

  completed(plate: number): LocalSlice | undefined {
    const value = this.#plates.get(plate)?.value;
    return value?.status === "complete" && value.current() ? value : undefined;
  }

  state(plate: number): State {
    const value = this.#plates.get(plate)?.value;
    if (value?.status === "complete") return this.completed(plate) ? { status: "complete" } : { status: "idle" };
    return value ?? { status: "idle" };
  }

  #discard(attempt: Attempt) {
    if (this.#plates.get(attempt.plate) !== attempt) return;
    this.#plates.delete(attempt.plate);
    if (this.#active === attempt) this.#active = undefined;
    attempt.watch.abort();
    attempt.cancel.abort();
    this.#changed();
  }

  cancel() {
    const attempt = this.#active;
    if (!attempt) return;
    this.#active = undefined;
    attempt.value = { status: "refused", reason: "cancelled" };
    attempt.cancel.abort();
    this.#changed();
  }

  async start(plate: number, entry: Entry, options: Options) {
    if (this.busy) return;
    const revision = this.plans.untilEdited(plate);
    if (!revision) return;
    const previous = this.#plates.get(plate);
    const attempt: Attempt = {
      plate,
      cancel: new AbortController(),
      watch: new AbortController(),
      value: { status: "running", percent: null },
    };
    this.#active = attempt;
    this.#plates.set(plate, attempt);
    const invalidate = () => this.#discard(attempt);
    const watch = { signal: attempt.watch.signal, once: true };
    revision.addEventListener("abort", invalidate, watch);
    options.lifetime?.addEventListener("abort", invalidate, watch);
    previous?.watch.abort();
    previous?.cancel.abort();
    this.#changed();
    const reply = await entry
      .slice(this.plans, plate, {
        ...options,
        cancel: attempt.cancel.signal,
        onEvent: (event) => {
          if (this.#active !== attempt || event.op !== "progress") return;
          attempt.value = { status: "running", percent: event.percent };
          this.#changed();
        },
      })
      .catch(() => ({ status: "refused", reason: "unavailable" }) as const);
    if (this.#active !== attempt) return;
    this.#active = undefined;
    if (reply.status === "complete") {
      if (!reply.belongsTo(this.plans, plate) || !reply.current()) return invalidate();
      // A newer preparation can supersede a result without editing the plate.
      reply.signal.addEventListener("abort", invalidate, watch);
    }
    attempt.value = reply;
    this.#changed();
  }
}

const sessions = new WeakMap<OpenModel, LocalJobs>();

/** The open model outlives individual editor attachments. Only explicit starts run an engine. */
export function localJobsFor(model: OpenModel) {
  const current = sessions.get(model);
  if (current) return current;
  const jobs = new LocalJobs(model.plans);
  sessions.set(model, jobs);
  return jobs;
}
