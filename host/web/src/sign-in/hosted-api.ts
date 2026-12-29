import { safeNext } from "./flow";
import { passkeyCreationOptions } from "./passkey";

export const hostedProviders = { google: "Google", github: "GitHub" };
export type HostedProvider = keyof typeof hostedProviders;

export type Enrollment = {
  purpose: "setup" | "join";
  code: string;
  name: string;
};

export type HostedStart = {
  provider: HostedProvider;
  remember: boolean;
  next: string;
  enrollment?: Enrollment;
};

export type HostedApproval = {
  id: string;
  reviewUrl: string;
  comparisonCode: string;
  expiresAtMs: number;
};

export type HostedProof = { id: string; tab_proof: string };
export type HostedFailure = { kind: "rate-limited"; retryMs: number } | { kind: "refused" | "ended" | "unavailable" };

type Started = { kind: "started"; approval: HostedApproval } | HostedFailure;
type Final = { kind: "finished"; next: string } | HostedFailure;
type Polled = Final | { kind: "pending" } | { kind: "register"; publicKey: PublicKeyCredentialCreationOptions };

const UNAVAILABLE = { kind: "unavailable" } as const;

export async function startHosted(start: HostedStart, tabProof: string, signal: AbortSignal): Promise<Started> {
  const response = await post("start", { ...start, next: safeNext(start.next), tab_proof: tabProof }, signal);
  if (response?.status !== 201) return failure(response);
  const approval = approvalOf(await bodyOf(response), tabProof);
  return approval ? { kind: "started", approval } : UNAVAILABLE;
}

function approvalOf(value: Record<string, unknown> | null, tabProof: string): HostedApproval | null {
  const { id, review_url, comparison_code, expires_at } = value ?? {};
  if (!nonempty(id) || !nonempty(comparison_code)) return null;
  if (typeof expires_at !== "number" || !Number.isSafeInteger(expires_at)) return null;
  const reviewUrl = nonempty(review_url) ? safeReviewUrl(review_url, tabProof) : null;
  return reviewUrl ? { id, reviewUrl, comparisonCode: comparison_code, expiresAtMs: expires_at * 1000 } : null;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export async function pollHosted(proof: HostedProof, signal: AbortSignal): Promise<Polled> {
  const response = await post("poll", proof, signal);
  if (response?.status === 202) return { kind: "pending" };
  if (response?.status !== 200) return failure(response);
  const body = await bodyOf(response);
  if (!body || !Object.hasOwn(body, "registration")) return destinationOf(body);
  const publicKey = passkeyCreationOptions(body["registration"]);
  return publicKey && !Object.hasOwn(body, "next") ? { kind: "register", publicKey } : UNAVAILABLE;
}

export async function completeHosted(
  proof: HostedProof,
  credential: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Final> {
  const response = await post("complete", { ...proof, credential }, signal);
  return response?.status === 200 ? destinationOf(await bodyOf(response)) : failure(response);
}

export async function cancelHosted(
  proof: HostedProof,
  signal: AbortSignal,
): Promise<{ kind: "cancelled" } | HostedFailure> {
  const response = await post("cancel", proof, signal);
  return response?.status === 204 ? { kind: "cancelled" } : failure(response);
}

function safeReviewUrl(value: string, tabProof: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || decodeURIComponent(url.href).includes(tabProof)) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

async function post(path: "start" | "poll" | "complete" | "cancel", body: object, signal: AbortSignal) {
  try {
    return await fetch(`/login/hosted/${path}`, {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Prism3D-Hosted-Action": "browser" },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    return null;
  }
}

async function bodyOf(response: Response): Promise<Record<string, unknown> | null> {
  const body: unknown = await response.json().catch(() => null);
  return isRecord(body) ? body : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function destinationOf(body: Record<string, unknown> | null): Final {
  const next = body?.["next"];
  return body && typeof next === "string" && !Object.hasOwn(body, "registration")
    ? { kind: "finished", next: safeNext(next) }
    : UNAVAILABLE;
}

function failure(response: Response | null): HostedFailure {
  if (response?.status === 429)
    return { kind: "rate-limited", retryMs: retryDelay(response.headers.get("Retry-After")) };
  if (response?.status === 403) return { kind: "refused" };
  if (response?.status === 410) return { kind: "ended" };
  return UNAVAILABLE;
}

function retryDelay(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
