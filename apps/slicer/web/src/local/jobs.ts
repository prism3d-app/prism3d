import type { ResolvedSelection } from "@prism3d/slicer-sdk/protocol";
import { checkSaved } from "../availability/picker";
import type { EngineChoices } from "../availability/preferences";
import type { EditorPlateId } from "../open/editor-document";
import type { OpenModel } from "../open/open-model";
import type { Selection } from "../open/plate-plans";
import { describeLocal, type LocalSlice } from "./plate";

type Entry = Extract<Awaited<ReturnType<typeof describeLocal>>, { status: "ready" }>;
type Reply = Awaited<ReturnType<Entry["slice"]>>;
type Running = { readonly status: "running"; readonly percent: number | null };
type State = Running | Exclude<Reply, LocalSlice> | { readonly status: "idle" } | { readonly status: "complete" };

interface Attempt {
  readonly plate: EditorPlateId;
  readonly cancel: AbortController;
  readonly watch: AbortController;
  value: Running | Reply;
}

// Resolve only metadata here. The plate adapter will verify the host's exact
// description against the plan before asking either asset reader for bytes.
export function resolveLocalGrant(
  model: OpenModel,
  plate: EditorPlateId,
  choices: Extract<EngineChoices, { status: "ready" }>,
) {
  return resolveSelectionGrant(model, model.plans.read(plate)?.selection, choices);
}

export function resolveSelectionGrant(
  model: OpenModel,
  saved: Selection | null | undefined,
  choices: Extract<EngineChoices, { status: "ready" }>,
) {
  const { runtime } = choices;
  const session = runtime.sessionSignal;
  if (!session || !runtime.openWork.sessions.includes(model))
    return { status: "refused", reason: "access-lost" } as const;
  if (!saved) return { status: "refused", reason: "selection" } as const;
  return grantFor(saved, choices, session);
}

function grantFor(saved: Selection, choices: Extract<EngineChoices, { status: "ready" }>, session: AbortSignal) {
  const unavailable = { status: "refused", reason: "unavailable" } as const;
  try {
    const input = choices.availability();
    if (!input) return unavailable;
    const decision = checkSaved(input, saved);
    if (decision.status === "refused") return decision;
    const grant = choices.runtime.resolveBrowserSlice(saved);
    if (!grant) return unavailable;
    const lifetime = AbortSignal.any([session, grant.lifetime]);
    if (lifetime.aborted) return { status: "refused", reason: "access-lost" } as const;
    return { status: "ready", grant, lifetime } as const;
  } catch {
    return unavailable;
  }
}

class LocalJobs {
  readonly #listeners = new Set<() => void>();
  readonly #plates = new Map<EditorPlateId, Attempt>();
  readonly #previous = new Map<EditorPlateId, { selection: ResolvedSelection; session: AbortSignal }>();
  #active: Attempt | undefined;

  constructor(private readonly model: OpenModel) {}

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

  get runningPlate() {
    return this.#active?.plate;
  }

  completed(plate: EditorPlateId): LocalSlice | undefined {
    const value = this.#plates.get(plate)?.value;
    return value?.status === "complete" && value.current() ? value : undefined;
  }

  previous(plate: EditorPlateId) {
    const prior = this.#previous.get(plate);
    return prior && !prior.session.aborted ? prior.selection : undefined;
  }

  // Retain provenance only. A stale file must never be returned as a current completion.
  #edited(attempt: Attempt, session: AbortSignal | null) {
    const { value, plate } = attempt;
    if (session && value.status === "complete" && this.model.plates.some((entry) => entry.id === plate)) {
      this.#previous.set(plate, { selection: value.result.recipe.selection, session });
    }
    this.#discard(attempt);
  }

  state(plate: EditorPlateId): State {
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

  async start(plate: EditorPlateId, choices: EngineChoices) {
    if (this.busy) return;
    const revision = this.model.plans.untilEdited(plate);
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
    const session = choices.status === "ready" ? choices.runtime.sessionSignal : null;
    revision.addEventListener("abort", () => this.#edited(attempt, session), watch);
    session?.addEventListener("abort", invalidate, watch);
    previous?.watch.abort();
    previous?.cancel.abort();
    this.#changed();
    const reply = await this.#run(attempt, choices).catch(
      () => ({ status: "refused", reason: "unavailable" }) as const,
    );
    if (this.#active !== attempt) return;
    this.#active = undefined;
    if (reply.status === "complete") {
      if (!reply.belongsTo(this.model.plans, plate) || !reply.current()) return invalidate();
      this.#previous.delete(plate);
      // A newer preparation can supersede a result without editing the plate.
      reply.signal.addEventListener("abort", invalidate, watch);
    }
    attempt.value = reply;
    this.#changed();
  }

  async #run(attempt: Attempt, choices: EngineChoices): Promise<Reply> {
    const { plate, cancel } = attempt;
    if (choices.status !== "ready" || cancel.signal.aborted) return { status: "refused", reason: "unavailable" };
    const resolved = resolveLocalGrant(this.model, plate, choices);
    if (resolved.status === "refused") return resolved;
    const { grant, lifetime } = resolved;
    grant.lifetime.addEventListener("abort", () => this.#discard(attempt), {
      signal: attempt.watch.signal,
      once: true,
    });
    const entry = await describeLocal(grant.engine);
    if (entry.status === "refused") return entry;
    return entry.slice(this.model.plans, plate, {
      lifetime,
      availability: choices.availability,
      cancel: cancel.signal,
      source: grant.source,
      timeoutMs: grant.timeoutMs,
      onEvent: (event) => {
        if (this.#active !== attempt || event.op !== "progress") return;
        attempt.value = { status: "running", percent: event.percent };
        this.#changed();
      },
    });
  }
}

const sessions = new WeakMap<OpenModel, LocalJobs>();

/** The open model outlives individual editor attachments. Only explicit starts run an engine. */
export function localJobsFor(model: OpenModel) {
  const current = sessions.get(model);
  if (current) return current;
  const jobs = new LocalJobs(model);
  sessions.set(model, jobs);
  return jobs;
}
