import type { ReactiveController, ReactiveControllerHost } from "lit";
import { safeNext } from "./flow";
import {
  cancelPairing,
  completePairing,
  type PairingProblem,
  type PairingRequest,
  type Purpose,
  pairingStatus,
  startPairing,
} from "./pairing-api";

// At most 75 polls over five minutes; leave room in the Host's read budget
// for status latency and new registration options after a cancelled prompt.
const POLL_MS = 4000;
const TICK_MS = 1000;
const REQUEST_LIFETIME_MS = 5 * 60_000;

type View =
  | { kind: "closed" | "choose" | "starting" | "cancelling" }
  | { kind: "pending" | "approved" | "finishing"; request: PairingRequest; problem?: PairingProblem }
  | { kind: "ended"; problem: PairingProblem };

export class BrowserPairing implements ReactiveController {
  view: View = { kind: "closed" };
  private activity: AbortController | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private focusedView: View["kind"] = "closed";

  constructor(private readonly host: ReactiveControllerHost & HTMLElement) {
    host.addController(this);
  }

  hostUpdated() {
    const { kind } = this.view;
    if (kind === this.focusedView) return;
    this.focusedView = kind;
    const selector = kind === "closed" ? "[data-pairing-trigger]" : "[data-pairing-focus]";
    this.host.querySelector<HTMLElement>(selector)?.focus();
  }

  hostDisconnected() {
    this.reset();
  }

  open = () => {
    this.stop();
    this.show({ kind: "choose" });
  };

  reset = () => {
    this.stop();
    this.show({ kind: "closed" });
  };

  async start(purpose: Purpose, next: string) {
    if (this.view.kind !== "choose") return;
    const activity = new AbortController();
    this.activity = activity;
    this.show({ kind: "starting" });
    const result = await startPairing(purpose, activity.signal);
    if (activity.signal.aborted) return;
    if ("problem" in result) {
      this.end(result.problem);
      return;
    }
    const now = Date.now();
    const deadline = Math.min(result.value.deadline, now + REQUEST_LIFETIME_MS);
    if (deadline <= now) {
      this.end("expired");
      return;
    }
    const request = { ...result.value, deadline };
    this.expiry = setTimeout(() => this.end("expired"), deadline - now);
    this.show({ kind: "pending", request });
    this.ticker = setInterval(() => this.host.requestUpdate(), TICK_MS);
    this.schedule(request, activity.signal, next);
  }

  private schedule(request: PairingRequest, signal: AbortSignal, next: string) {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(request, signal, next), POLL_MS);
  }

  private async poll(request: PairingRequest, signal: AbortSignal, next: string) {
    const result = await pairingStatus(request, signal);
    if (signal.aborted || !this.waiting) return;
    if ("problem" in result) {
      this.refused(result.problem);
      return;
    }
    if (result.value === "approved" && this.view.kind === "pending") {
      this.show({ kind: "approved", request });
      if (request.proof.purpose === "session") {
        await this.finish(next);
        return;
      }
    }
    this.schedule(request, signal, next);
  }

  private get waiting() {
    return this.view.kind === "pending" || this.view.kind === "approved";
  }

  async finish(next: string) {
    const { view, activity } = this;
    if (view.kind !== "approved" || !activity) return;
    const { request } = view;
    clearTimeout(this.pollTimer);
    this.show({ kind: "finishing", request });
    const problem = await completePairing(request, activity.signal);
    if (activity.signal.aborted) return;
    if (problem === null) {
      this.stop();
      window.location.assign(`${window.location.origin}${safeNext(next)}`);
    } else if (problem === "prompt") {
      this.show({ kind: "approved", request, problem });
      this.schedule(request, activity.signal, next);
    } else {
      this.refused(problem);
    }
  }

  async cancel() {
    const { view } = this;
    if (view.kind !== "pending" && view.kind !== "approved") return;
    this.stop();
    const activity = new AbortController();
    this.activity = activity;
    this.show({ kind: "cancelling" });
    const problem = await cancelPairing(view.request, activity.signal);
    if (activity.signal.aborted) return;
    if (problem) this.end(problem);
    else this.reset();
  }

  private end(problem: PairingProblem) {
    this.stop();
    this.show({ kind: "ended", problem });
  }

  private refused(problem: PairingProblem) {
    const hadApproval = this.view.kind === "approved" || this.view.kind === "finishing";
    this.end(problem === "ended" && hadApproval ? "approval-ended" : problem);
  }

  private show(view: View) {
    this.view = view;
    this.host.requestUpdate();
  }

  private stop() {
    this.activity?.abort();
    this.activity = undefined;
    clearTimeout(this.expiry);
    clearTimeout(this.pollTimer);
    clearInterval(this.ticker);
  }
}
