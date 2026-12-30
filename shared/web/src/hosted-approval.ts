/** The same Identity review handoff for sign-in and account changes. */
export const hostedProviders = { google: "Google", github: "GitHub" };
export type HostedProvider = keyof typeof hostedProviders;

export interface HostedApproval {
  readonly id: string;
  readonly reviewUrl: string;
  readonly comparisonCode: string;
  readonly expiresAtMs: number;
}

export type HostedProof = { readonly id: string; readonly tab_proof: string };

// The Workshop enforces a minimum poll interval and caps each approval at five minutes.
export const POLL_INTERVAL_MS = 2000;
export const APPROVAL_LIMIT_MS = 5 * 60_000;
export const REQUEST_TIMEOUT_MS = 10_000;

export function newTabProof() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function approvalOf(value: Record<string, unknown> | null, tabProof: string): HostedApproval | null {
  const { id, review_url, comparison_code, expires_at } = value ?? {};
  if (!nonempty(id) || !validCode(comparison_code) || !validExpiry(expires_at)) return null;
  const reviewUrl = nonempty(review_url) ? safeReviewUrl(review_url, tabProof) : null;
  return reviewUrl ? { id, reviewUrl, comparisonCode: comparison_code, expiresAtMs: expires_at * 1000 } : null;
}

function validCode(value: unknown): value is string {
  return nonempty(value) && /^[A-F0-9]{6}$/.test(value);
}

function validExpiry(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Number.isFinite(new Date(value * 1000).getTime());
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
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

export function retryDelay(value: string | null) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
