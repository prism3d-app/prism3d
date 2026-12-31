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
export type StatusReply = Result<Status> | { retry: true };
export type Completion = PairingProblem | "unconfirmed" | null;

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

function validQrSize(size: unknown): size is number {
  return typeof size === "number" && Number.isInteger(size) && size >= 29 && size <= 185;
}

function qrCode(value: unknown, origin: string, code: string): QR | null {
  if (!value || typeof value !== "object") return null;
  const { url, size, path } = value as Partial<QR>;
  const expected = new URL("/settings?view=approve-browser", origin);
  expected.hash = `pairing=${code}`;
  if (url !== expected.href || !validQrSize(size)) return null;
  return typeof path === "string" && path !== "" ? { url, size, path } : null;
}

export async function startPairing(purpose: Purpose, signal: AbortSignal): Promise<Result<PairingRequest>> {
  const tabProof = text(crypto.getRandomValues(new Uint8Array(32)));
  const { status, body } = await send("start", { purpose, tab_proof: tabProof }, signal);
  return status === 201 ? readStart(body, tabProof, purpose) : { problem: refusal(status) };
}

function remainingDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 300_000;
}

function readStart(body: Record<string, unknown>, tabProof: string, purpose: Purpose): Result<PairingRequest> {
  const { id, code, origin, remaining_ms: remaining, qr } = body;
  if (origin !== window.location.origin || body["purpose"] !== purpose) return { problem: "wrong-workshop" };
  if (
    typeof id !== "string" ||
    typeof code !== "string" ||
    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) ||
    !remainingDuration(remaining)
  ) {
    return { problem: "unavailable" };
  }
  return {
    value: {
      proof: { id, purpose, tab_proof: tabProof },
      code,
      origin,
      deadline: Date.now() + remaining,
      qr: qrCode(qr, origin, code),
    },
  };
}

function uncertain(status: number) {
  return status === 0 || status >= 500;
}

export async function pairingStatus(request: PairingRequest, signal: AbortSignal): Promise<StatusReply> {
  const { status, body } = await send("status", request.proof, signal);
  if (uncertain(status)) return { retry: true };
  if (status !== 200) return { problem: refusal(status) };
  const state = body["state"];
  if (state === "pending" || state === "approved") return { value: state };
  return { problem: state === "denied" ? "denied" : "ended" };
}

export async function cancelPairing(request: PairingRequest, signal: AbortSignal): Promise<PairingProblem | null> {
  const { status } = await send("cancel", request.proof, signal);
  return status === 204 ? null : refusal(status);
}

export async function completePairing(
  request: PairingRequest,
  signal: AbortSignal,
  submitted: () => void,
): Promise<Completion> {
  const input = request.proof.purpose === "passkey" ? await registration(request, signal) : { value: request.proof };
  if ("problem" in input) return input.problem;
  if (signal.aborted) return "prompt";
  submitted();
  const { status } = await send("complete", input.value, signal);
  if (uncertain(status)) return "unconfirmed";
  return status === 204 ? null : refusal(status);
}

async function registration(request: PairingRequest, signal: AbortSignal): Promise<Result<object>> {
  const options = await send("options", request.proof, signal);
  if (options.status !== 200) return { problem: refusal(options.status) };
  const publicKey = passkeyCreationOptions(options.body);
  const ceremony = options.body["ceremony"];
  if (!publicKey || typeof ceremony !== "string") return { problem: "unavailable" };
  if (signal.aborted) return { problem: "prompt" };
  const created = await createPasskey(publicKey, navigator.credentials, signal);
  if (created.kind === "refused") return { problem: created.error === "held" ? "held" : "prompt" };
  return { value: { ...request.proof, ceremony, credential: created.credential } };
}
