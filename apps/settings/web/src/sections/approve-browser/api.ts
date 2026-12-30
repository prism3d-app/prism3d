import type { Mutation, RequestContext } from "@prism3d/shared/runtime";
import { host, json, record, text } from "../sign-in/session";

export interface Review {
  readonly handle: string;
  readonly code: string;
  readonly origin: string;
  readonly purpose: "session" | "passkey";
  readonly deadline: number;
  readonly options: PublicKeyCredentialRequestOptionsJSON | null;
}

export type Problem = "ended" | "wrong-address" | "rate-limit" | "unavailable" | "signed-out" | "no-proof";
type Reply =
  { kind: "review"; review: Review } | { kind: "approved" | "denied" } | { kind: "problem"; problem: Problem };
export type Command = { kind: "lookup"; code: string } | { kind: "approve" | "deny"; review: Review };
type Input = Command & { signal: AbortSignal };
const path = "session/pairing";
const timeout = 10_000;
const failed: Reply = { kind: "problem", problem: "unavailable" };

function post(context: RequestContext, signal: AbortSignal, action: string, body: object) {
  return context.request(`${path}/${action}`, {
    method: "POST",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    headers: {
      "Content-Type": "application/json",
      "X-Workshop-Pairing": "browser",
      "X-Filament-If-Profile": context.session.access.profile,
    },
    body: JSON.stringify(body),
  });
}

function refusal(status: number): Reply {
  switch (status) {
    case 401:
      return { kind: "problem", problem: "signed-out" };
    case 403:
      return { kind: "problem", problem: "wrong-address" };
    case 410:
      return { kind: "problem", problem: "ended" };
    case 429:
      return { kind: "problem", problem: "rate-limit" };
    default:
      return failed;
  }
}

function selector(value: unknown): value is string {
  return text(value) && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value);
}

function requestOptions(value: unknown): PublicKeyCredentialRequestOptionsJSON | null {
  const key = record(value) && value["publicKey"];
  return record(key) && text(key["challenge"]) ? { ...key, challenge: key["challenge"] } : null;
}

function deadlineOf(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return Number.NaN;
  return value >= 0 && value <= 300_000 ? Date.now() + value : Number.NaN;
}

function readReview(value: unknown): Reply {
  if (!record(value)) return failed;
  const { review, purpose, code, origin, remaining_ms: remaining, options } = value;
  if (origin !== window.location.origin) return { kind: "problem", problem: "wrong-address" };
  const deadline = deadlineOf(remaining);
  if (!text(review) || !selector(code) || !Number.isFinite(deadline)) return failed;
  if (purpose !== "session" && purpose !== "passkey") return failed;
  return {
    kind: "review",
    review: { handle: review, code, origin, purpose, deadline, options: requestOptions(options) },
  };
}

async function assertion(review: Review, signal: AbortSignal) {
  if (!review.options || typeof globalThis.PublicKeyCredential?.parseRequestOptionsFromJSON !== "function") return null;
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(review.options);
  const credential = await navigator.credentials.get({ publicKey, signal });
  return credential instanceof PublicKeyCredential ? credential.toJSON() : null;
}

async function decide(input: Exclude<Input, { kind: "lookup" }>, context: RequestContext): Promise<Reply> {
  const { kind, review, signal } = input;
  const body: { review: string; credential?: object } = { review: review.handle };
  if (kind === "approve") {
    const credential = await assertion(review, AbortSignal.any([signal, context.signal])).catch(() => null);
    if (!credential) return { kind: "problem", problem: "no-proof" };
    body.credential = credential;
  }
  signal.throwIfAborted();
  const response = await post(context, signal, kind, body);
  if (response.status !== 204) return refusal(response.status);
  return { kind: kind === "approve" ? "approved" : "denied" };
}

export const decidePairing: Mutation<Input, Reply> = {
  owner: host,
  transient: true,
  record: () => [path],
  async write(input, context) {
    try {
      if (input.kind !== "lookup") return await decide(input, context);
      const response = await post(context, input.signal, "review", { code: input.code });
      return response.status === 200 ? readReview(await json(response)) : refusal(response.status);
    } catch {
      return failed;
    }
  },
};
