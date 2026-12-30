import type { Result } from "@prism3d/cad-sdk";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { OpenDesign } from "../open/open-design";
import type { authorizedOperation } from "./authorized";

type Runtime = Pick<BrowserRuntime, "openWork" | "sessionSignal">;
type Complete = Extract<Result, { ok: true }>;
type Refusal = Extract<Result, { ok: false }>["reason"];
type Bind = ReturnType<typeof authorizedOperation>;

export interface OperationGrant {
  /** A changed selection or qualification must end this binding, even if no invocation is active. */
  readonly lifetime: AbortSignal;
  readonly bind: Bind;
}

type State =
  | { readonly status: "idle" | "running" }
  | { readonly status: "refused"; readonly reason: Refusal }
  | { readonly status: "complete"; readonly number: number; readonly result: Complete };

interface Attempt {
  readonly held: () => boolean;
  readonly authority: AbortSignal;
  readonly revision: AbortSignal;
  readonly purpose: AbortSignal;
  readonly stop: AbortController;
  state: State;
}

function admit(design: OpenDesign, runtime: Runtime, purpose: AbortSignal, resolve: () => OperationGrant | undefined) {
  const session = runtime.sessionSignal;
  const held = () => runtime.sessionSignal === session && runtime.openWork.sessions.includes(design);
  if (!session || session.aborted || !held()) return "withdrawn";
  const revision = design.operationRevision();
  if (!revision || purpose.aborted) return "stale";
  const grant = resolve();
  if (!grant) return "unavailable";
  const attempt: Attempt = {
    held,
    authority: AbortSignal.any([session, grant.lifetime]),
    revision: revision.signal,
    purpose,
    stop: new AbortController(),
    state: { status: "running" },
  };
  return { grant, attempt, number: revision.number };
}

function invalid({ held, authority, revision, purpose, stop }: Attempt): State | undefined {
  if (authority.aborted || !held()) return { status: "refused", reason: "withdrawn" };
  if (revision.aborted || purpose.aborted) return { status: "refused", reason: "stale" };
  if (stop.signal.aborted) return { status: "refused", reason: "cancelled" };
  return undefined;
}

/**
 * Page-side operation state, not CAD document state. Fixture results neither replace the shown
 * drawing nor enter undo, draft, save, or manufacturing outputs.
 */
class OpenOperation {
  #attempt: Attempt | undefined;
  #refused: Refusal | undefined;

  constructor(private readonly design: OpenDesign) {}

  get state(): State {
    const current = this.#attempt;
    if (current) return invalid(current) ?? current.state;
    return this.#refused ? { status: "refused", reason: this.#refused } : { status: "idle" };
  }

  cancel() {
    if (this.state.status === "running") this.#attempt?.stop.abort();
  }

  async start(
    runtime: Runtime,
    purpose: AbortSignal,
    resolve: () => OperationGrant | undefined,
    recipe: string,
    sources: readonly Blob[],
  ): Promise<void> {
    this.#attempt?.stop.abort();
    this.#attempt = undefined;
    const admission = admit(this.design, runtime, purpose, resolve);
    if (typeof admission === "string") {
      this.#refused = admission;
      return;
    }
    const { attempt, grant, number } = admission;
    this.#attempt = attempt;
    if (invalid(attempt)) return;
    const context = AbortSignal.any([attempt.authority, attempt.revision, attempt.purpose, attempt.stop.signal]);
    context.addEventListener(
      "abort",
      () => {
        // Release completed blobs too; they are no longer eligible to be consumed.
        attempt.state = { status: "idle" };
      },
      { once: true },
    );
    const result = await this.#evaluate(grant, context, recipe, sources);
    if (this.#attempt !== attempt || invalid(attempt)) return;
    attempt.state = result.ok ? { status: "complete", number, result } : { status: "refused", reason: result.reason };
  }

  async #evaluate(
    grant: OperationGrant,
    context: AbortSignal,
    recipe: string,
    sources: readonly Blob[],
  ): Promise<Result> {
    try {
      return await grant.bind(context).evaluate(recipe, sources);
    } catch {
      return { ok: false, reason: "failed" };
    }
  }
}

const operations = new WeakMap<OpenDesign, OpenOperation>();

/** An editor attachment may come and go without creating another operation for the same open design. */
export function openOperationFor(design: OpenDesign) {
  const current = operations.get(design);
  if (current) return current;
  const next = new OpenOperation(design);
  operations.set(design, next);
  return next;
}
