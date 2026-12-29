import type { ReactiveController, ReactiveControllerHost } from "lit";
import {
  cancelHosted,
  completeHosted,
  type HostedApproval,
  type HostedFailure,
  type HostedProof,
  type HostedStart,
  pollHosted,
  startHosted,
} from "./hosted-api";
import { createPasskey, text } from "./passkey";

const POLL_INTERVAL_MS = 2000;
// Bound the operations that have no active approval deadline yet.
const REQUEST_TIMEOUT_MS = 10_000;
const APPROVAL_LIMIT_MS = 5 * 60_000;

type View =
  | { kind: "idle" | "starting" | "cancelling" | "redirecting" }
  | { kind: "review"; approval: HostedApproval; throttled: boolean }
  | { kind: "passkey"; error: string | null }
  | { kind: "registering" }
  | { kind: "notice"; notice: HostedFailure["kind"] | "cancelled" };

type Checking = { action: AbortController; proof: HostedProof; enrollment: boolean; deadlineMs: number };
type State =
  | { kind: "idle" | "redirecting" }
  | { kind: "starting" | "cancelling"; action: AbortController }
  | (Extract<View, { kind: "review" }> & Checking)
  | (Extract<View, { kind: "passkey" }> & Checking & { publicKey: PublicKeyCredentialCreationOptions })
  | (Extract<View, { kind: "registering" }> & Checking)
  | Extract<View, { kind: "notice" }>;

/** An approval lives only in this element, and at most one poll is in flight. */
export class HostedSignIn implements ReactiveController {
  private current: State = { kind: "idle" };
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  get view(): View {
    return this.current;
  }

  get busy() {
    return this.current.kind !== "idle" && this.current.kind !== "notice";
  }

  hostDisconnected() {
    this.reset();
  }

  reset() {
    this.stop({ kind: "idle" });
  }

  async start(input: HostedStart) {
    if (this.busy) return;
    const action = new AbortController();
    this.show({ kind: "starting", action });
    const tabProof = text(crypto.getRandomValues(new Uint8Array(32)));
    const result = await startHosted(input, tabProof, requestSignal(action));
    if (action.signal.aborted) return;
    if (result.kind !== "started") {
      this.end(result.kind);
      return;
    }
    const { approval } = result;
    const now = Date.now();
    const deadlineMs = Math.min(approval.expiresAtMs, now + APPROVAL_LIMIT_MS);
    const remaining = deadlineMs - now;
    if (remaining <= 0) {
      this.end("ended");
      return;
    }
    this.expiryTimer = setTimeout(() => this.end("ended"), remaining);
    this.show({
      kind: "review",
      action,
      approval,
      deadlineMs,
      proof: { id: approval.id, tab_proof: tabProof },
      enrollment: input.enrollment !== undefined,
      throttled: false,
    });
    this.schedulePoll(POLL_INTERVAL_MS);
  }

  async cancel() {
    const previous = this.current;
    if (previous.kind === "starting") {
      // No request ID was received; the Host will expire any abandoned start.
      this.end("cancelled");
      return;
    }
    if (!("proof" in previous)) return;
    const action = new AbortController();
    this.stop({ kind: "cancelling", action });
    const result = await cancelHosted(previous.proof, requestSignal(action));
    if (!action.signal.aborted) this.end(result.kind);
  }

  async addPasskey() {
    const previous = this.current;
    if (previous.kind !== "passkey") return;
    const { action, deadlineMs, proof, enrollment, publicKey } = previous;
    if (Date.now() >= deadlineMs) {
      this.end("ended");
      return;
    }
    const { signal } = action;
    this.show({ kind: "registering", action, deadlineMs, proof, enrollment });
    const result = await createPasskey(publicKey, undefined, signal).catch(() => null);
    if (signal.aborted) return;
    if (!result || result.kind === "refused") {
      this.show({ ...previous, error: result?.error ?? "browser" });
      return;
    }
    const reply = await completeHosted(proof, result.credential, signal);
    if (!signal.aborted) this.finish(reply);
  }

  private async poll() {
    const previous = this.current;
    if (previous.kind !== "review") return;
    const { action, proof, enrollment, deadlineMs } = previous;
    const { signal } = action;
    if (Date.now() >= deadlineMs) {
      this.end("ended");
      return;
    }
    const result = await pollHosted(proof, requestSignal(action));
    if (signal.aborted) return;
    if (result.kind === "pending" || result.kind === "rate-limited") {
      const throttled = result.kind === "rate-limited";
      this.show({ ...previous, throttled });
      this.schedulePoll(throttled ? Math.max(POLL_INTERVAL_MS, result.retryMs) : POLL_INTERVAL_MS);
    } else if (result.kind === "register") {
      if (enrollment)
        this.show({ kind: "passkey", action, proof, enrollment, deadlineMs, publicKey: result.publicKey, error: null });
      else this.end("unavailable");
    } else if (result.kind === "finished" && enrollment) {
      // Hosted approval alone cannot enroll a new profile.
      this.end("unavailable");
    } else {
      this.finish(result);
    }
  }

  private schedulePoll(delayMs: number) {
    if (this.current.kind !== "review" || delayMs >= this.current.deadlineMs - Date.now()) return;
    this.pollTimer = setTimeout(() => void this.poll(), delayMs);
  }

  private finish(result: { kind: "finished"; next: string } | HostedFailure) {
    if (result.kind === "finished") {
      this.stop({ kind: "redirecting" });
      window.location.assign(`${window.location.origin}${result.next}`);
    } else {
      this.end(result.kind);
    }
  }

  private end(notice: Extract<View, { kind: "notice" }>["notice"]) {
    this.stop({ kind: "notice", notice });
  }

  private stop(next: State) {
    if ("action" in this.current) this.current.action.abort();
    clearTimeout(this.expiryTimer);
    clearTimeout(this.pollTimer);
    this.show(next);
  }

  private show(state: State) {
    this.current = state;
    this.host.requestUpdate();
  }
}

function requestSignal(action: AbortController) {
  return AbortSignal.any([action.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
}
