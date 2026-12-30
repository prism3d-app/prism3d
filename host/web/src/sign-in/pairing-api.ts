import { createPasskey, passkeyCreationOptions, postJson, text } from "./passkey";

export type Purpose = "session" | "passkey";
export type PairingProblem =
  | "unavailable"
  | "ended"
  | "expired"
  | "approval-ended"
  | "rate-limit"
  | "wrong-workshop"
  | "signed-in"
  | "held"
  | "prompt"
  | "denied";

export type QR = { url: string; size: number; path: string };
export type PairingRequest = {
  proof: { id: string; purpose: Purpose; tab_proof: string };
  code: string;
  origin: string;
  deadline: number;
  qr: QR | null;
};

type Result<T> = { value: T } | { problem: PairingProblem };
type Status = "pending" | "approved";

const pairingHeaders = { "X-Workshop-Pairing": "browser" };
const REQUEST_TIMEOUT_MS = 10_000;

function send(action: string, input: unknown, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  return postJson(`/login/pairing/${action}`, input, deadline, pairingHeaders);
}

function refusal(status: number): PairingProblem {
  if (status === 403) return "wrong-workshop";
  if (status === 409) return "signed-in";
  if (status === 410) return "ended";
  if (status === 429) return "rate-limit";
  return "unavailable";
}

function qrCode(value: unknown, origin: string, code: string): QR | null {
  if (!value || typeof value !== "object") return null;
  const { url, size, path } = value as Partial<QR>;
  const expected = new URL("/settings?view=approve-browser", origin);
  expected.hash = `pairing=${code}`;
  if (url !== expected.href || typeof size !== "number" || !Number.isInteger(size) || size < 29 || size > 185) {
    return null;
  }
  return typeof path === "string" && path !== "" ? { url, size, path } : null;
}

export async function startPairing(purpose: Purpose, signal: AbortSignal): Promise<Result<PairingRequest>> {
  const tabProof = text(crypto.getRandomValues(new Uint8Array(32)));
  const { status, body } = await send("start", { purpose, tab_proof: tabProof }, signal);
  if (status !== 201) return { problem: refusal(status) };
  const { id, code, origin, expires_at: expires, qr } = body;
  if (origin !== window.location.origin || body["purpose"] !== purpose) return { problem: "wrong-workshop" };
  const deadline = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
  if (
    typeof id !== "string" ||
    typeof code !== "string" ||
    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) ||
    !Number.isFinite(deadline)
  ) {
    return { problem: "unavailable" };
  }
  return {
    value: { proof: { id, purpose, tab_proof: tabProof }, code, origin, deadline, qr: qrCode(qr, origin, code) },
  };
}

export async function pairingStatus(request: PairingRequest, signal: AbortSignal): Promise<Result<Status>> {
  const { status, body } = await send("status", request.proof, signal);
  if (status !== 200) return { problem: refusal(status) };
  const state = body["state"];
  if (state === "pending" || state === "approved") return { value: state };
  return { problem: state === "denied" ? "denied" : "ended" };
}

export async function cancelPairing(request: PairingRequest, signal: AbortSignal): Promise<PairingProblem | null> {
  const { status } = await send("cancel", request.proof, signal);
  return status === 204 ? null : refusal(status);
}

export async function completePairing(request: PairingRequest, signal: AbortSignal): Promise<PairingProblem | null> {
  let input: object = request.proof;
  if (request.proof.purpose === "passkey") {
    const options = await send("options", input, signal);
    if (options.status !== 200) return refusal(options.status);
    const publicKey = passkeyCreationOptions(options.body);
    const ceremony = options.body["ceremony"];
    if (!publicKey || typeof ceremony !== "string") return "unavailable";
    if (signal.aborted) return "prompt";
    const created = await createPasskey(publicKey, navigator.credentials, signal);
    if (created.kind === "refused") return created.error === "held" ? "held" : "prompt";
    input = { ...request.proof, ceremony, credential: created.credential };
  }
  if (signal.aborted) return "prompt";
  const { status } = await send("complete", input, signal);
  return status === 204 ? null : refusal(status);
}
