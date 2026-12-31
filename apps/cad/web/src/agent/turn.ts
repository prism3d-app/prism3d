import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { ExtrudeInput } from "../build/extrude";
import type { DesignState } from "../design/history";
import type { Answer } from "../open/worker-messages";
import { depthEdit, depthTarget, turnText } from "./depth-edit";
import { type ModelChoice, turn } from "./host";
import type { Reply, Usage } from "./stream";

interface Site {
  readonly revision: () => { readonly number: number; readonly signal: AbortSignal } | undefined;
  readonly design: () => DesignState;
  readonly confirmAccess: () => boolean | Promise<boolean>;
  readonly check: (input: ExtrudeInput, seen: number) => Promise<boolean>;
  readonly commit: (command: unknown, seen: number) => Promise<Answer | undefined>;
  readonly changed: () => void;
}

interface Exchange {
  readonly message: string;
  readonly provider: string;
  readonly model: string;
  readonly text: string;
}

interface Edit {
  readonly step: string;
  readonly name: string;
  readonly before: string;
  readonly after: string;
}

interface Send {
  readonly choice: ModelChoice;
  readonly step: string;
  readonly message: string;
  readonly seen: number;
}

type State =
  | { readonly status: "idle" }
  | (Exchange & { readonly status: "working" | "applying" | "stopped" })
  | (Exchange & { readonly status: "refused"; readonly code: string })
  | (Exchange & { readonly status: "finished"; readonly usage: Usage | null; readonly edit?: Edit });

const MAX_MESSAGE_BYTES = 256 * 1024;
type Target = NonNullable<ReturnType<typeof depthTarget>>;
type Revision = NonNullable<ReturnType<Site["revision"]>>;

function sessionFor(runtime: BrowserRuntime, { choice, message }: Send) {
  const access = runtime.sessionSignal;
  return access && !access.aborted && runtime.apiBase("host") && !choice.model.unsuitable && message.trim()
    ? access
    : undefined;
}

/** The open design, not the element, owns this exchange and the browser edit lock. */
export class AgentTurn {
  #state: State = { status: "idle" };
  #request: AbortController | undefined;
  #unwatchAccess: (() => void) | undefined;

  constructor(private readonly site: Site) {}

  get state() {
    return this.#state;
  }

  get busy() {
    return this.#state.status === "working" || this.#state.status === "applying";
  }

  stop = () => {
    const current = this.#state;
    if (current.status === "working") this.#interrupt({ ...current, status: "stopped" });
  };

  close() {
    this.#unwatchAccess?.();
    this.#unwatchAccess = undefined;
    this.#interrupt({ status: "idle" });
  }

  async send(runtime: BrowserRuntime, given: Send) {
    const access = sessionFor(runtime, given);
    if (this.busy || !access) return;
    const { choice, step, message, seen } = given;
    const exchange = { message, provider: choice.connection.label, model: choice.model.name, text: "" };
    this.#watchAccess(access);
    const revision = this.site.revision();
    const base = this.site.design();
    const target = depthTarget(base.design, step);
    if (!revision || base.number !== seen || revision.number !== seen || !target)
      return this.#show({ ...exchange, status: "refused", code: "design_changed" });
    const text = turnText(message, target, base.design.units);
    if (new TextEncoder().encode(text).byteLength > MAX_MESSAGE_BYTES)
      return this.#show({ ...exchange, status: "refused", code: "too_large" });
    await this.#exchange(runtime, choice, text, exchange, access, revision, target);
  }

  async #exchange(
    runtime: BrowserRuntime,
    choice: ModelChoice,
    text: string,
    exchange: Exchange & { text: string },
    access: AbortSignal,
    revision: Revision,
    target: Target,
  ) {
    const request = new AbortController();
    this.#request = request;
    const current = () => this.#request === request && !access.aborted;
    const stale = () => {
      if (current()) this.#interrupt({ ...exchange, status: "refused", code: "design_changed" });
    };
    const leave = () => {
      if (current()) this.stop();
    };
    revision.signal.addEventListener("abort", stale, { once: true, signal: request.signal });
    globalThis.addEventListener("pagehide", leave, { signal: request.signal });
    const refuse = (code: string) => {
      if (current()) this.#show({ ...exchange, status: "refused", code });
    };
    this.#show({ ...exchange, status: "working" });
    try {
      if (!(await this.site.confirmAccess())) return refuse("design_access");
      if (!current()) return;
      const result = await runtime.mutate(turn, {
        choice,
        text,
        signal: request.signal,
        onText: (delta) => {
          if (!current()) return;
          exchange.text += delta;
          this.#show({ ...exchange, status: "working" });
        },
      });
      if (!current()) return;
      await this.#finish(result, exchange, target, revision.number, current, refuse, () => {
        revision.signal.removeEventListener("abort", stale);
      });
    } catch {
      refuse(this.#state.status === "applying" ? "design_access" : "unreachable");
    } finally {
      globalThis.removeEventListener("pagehide", leave);
      revision.signal.removeEventListener("abort", stale);
      if (this.#request === request) this.#request = undefined;
    }
  }

  async #finish(
    result: Reply,
    exchange: Exchange,
    target: Target,
    seen: number,
    current: () => boolean,
    refuse: (code: string) => void,
    beginCommit: () => void,
  ) {
    if (result.status === "refused") return refuse(result.code);
    const { call, usage } = result;
    if (!call) return this.#show({ ...exchange, status: "finished", usage });
    if (call.name !== "cad_command") return refuse("unsupported_tool");
    const command = depthEdit(target, call.arguments);
    if (!command) return refuse("unsupported_edit");
    if (!(await this.site.check(command.input, seen))) return refuse("edit_refused");
    if (!current()) return;
    if (!(await this.site.confirmAccess())) return refuse("design_access");
    if (!current()) return;
    beginCommit();
    this.#show({ ...exchange, status: "applying" });
    const outcome = await this.site.commit(command, seen);
    if (!current()) return;
    if (!outcome?.ok) return refuse(outcome?.refusal.code === "changed" ? "design_changed" : "edit_refused");
    this.#show({
      ...exchange,
      status: "finished",
      usage,
      edit: {
        step: target.step.id,
        name: target.step.name,
        before: target.input.distance,
        after: command.input.distance,
      },
    });
  }

  #watchAccess(access: AbortSignal) {
    this.#unwatchAccess?.();
    const lost = () => this.close();
    access.addEventListener("abort", lost, { once: true });
    this.#unwatchAccess = () => access.removeEventListener("abort", lost);
  }

  #interrupt(state: State) {
    const request = this.#request;
    this.#request = undefined;
    request?.abort();
    this.#show(state);
  }

  #show(state: State) {
    this.#state = state;
    this.site.changed();
  }
}
