import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { screen } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import { mountSignIn } from "../mount";
import { bytes } from "../passkey";
import { attestation, passkeyBrowser, registration, resetPasskeyBrowser } from "./passkey-browser";

const prefix = "/login/pairing";
const code = "ABCD-2345";
const id = "60f74bee-7058-46cc-89c8-ab0e51a6b587";
const next = "/workspace/library?view=files";

beforeEach(() => {
  jest.useFakeTimers();
  setSystemTime(new Date("2030-03-08T12:00:00Z"));
});

afterEach(() => {
  resetFakeApi();
  resetPasskeyBrowser();
  jest.useRealTimers();
  setSystemTime();
});

function startReply(purpose = "session", seconds = 300, origin = location.origin) {
  return {
    status: 201,
    body: {
      id,
      purpose,
      origin,
      code,
      expires_at: "2026-12-30T12:05:00Z",
      remaining_ms: seconds * 1000,
      qr: { url: `${origin}/settings?view=approve-browser#pairing=${code}`, size: 45, path: "M4 4h1v1h-1z" },
    },
  };
}

function open() {
  history.replaceState(null, "", `/login?next=${encodeURIComponent(next)}#discard`);
  const api = fakeApi({
    "GET /api/sign-in": { body: { address: location.origin, passkeys: true, setup: false, providers: [] } },
    [`POST ${prefix}/start`]: startReply(),
  });
  return { api, page: mountSignIn(document.body) };
}

async function begin(action = "Sign in this time only") {
  (await screen.findByRole("button", { name: "Approve from another browser" })).click();
  await screen.findByRole("heading", { name: "Approve from another browser" });
  (await screen.findByRole("button", { name: action })).click();
}

async function tick(milliseconds: number) {
  jest.advanceTimersByTime(milliseconds);
  await setImmediate();
}

function proofFrom(body: unknown): string {
  if (!body || typeof body !== "object" || !("tab_proof" in body) || typeof body.tab_proof !== "string")
    throw new Error("Missing requester proof");
  return body.tab_proof;
}

test("a shared request presents a local QR selector and only completes after approval", async () => {
  const { api, page } = open();
  api.route(`POST ${prefix}/status`, { body: { state: "pending" } });
  api.route(`POST ${prefix}/complete`, { status: 204 });
  await begin();
  const qr = await screen.findByRole("link", { name: "Open the approval page on another browser" });
  expect(qr.getAttribute("href")).toBe(`${location.origin}/settings?view=approve-browser#pairing=${code}`);
  expect(qr.getAttribute("rel")).toBe("noopener noreferrer");
  expect(screen.getByLabelText("Matching code").textContent).toBe(code);
  expect(location.hash).toBe("");
  const [start] = api.sent("POST", `${prefix}/start`);
  const tabProof = proofFrom(start?.body);
  expect(bytes(tabProof)).toHaveLength(32);
  expect(start?.body).toEqual({ purpose: "session", tab_proof: tabProof });
  expect(page.innerHTML).not.toContain(tabProof);
  expect(location.href).not.toContain(tabProof);

  await tick(4000);
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
  api.route(`POST ${prefix}/status`, { body: { state: "approved" } });
  await tick(4000);
  expect(api.navigations()).toEqual([`${location.origin}${next}`]);
  for (const sent of [...api.sent("POST", `${prefix}/status`), ...api.sent("POST", `${prefix}/complete`)]) {
    expect(sent.body).toEqual({ id, purpose: "session", tab_proof: tabProof });
    expect(sent.query).toBe("");
    expect(sent.headers.get("X-Workshop-Pairing")).toBe("browser");
  }
  expect(api.sent("POST", `${prefix}/options`)).toHaveLength(0);
});

test("a personal passkey waits for an explicit action and a cancelled prompt can be retried", async () => {
  let cancelPrompt = true;
  passkeyBrowser(async ({ publicKey }) => {
    expect(Array.from(new Uint8Array(publicKey?.challenge as ArrayBuffer))).toEqual([0, 1, 2]);
    if (cancelPrompt) return null;
    return attestation;
  });
  const { api } = open();
  api.route(`POST ${prefix}/start`, startReply("passkey"));
  api.route(`POST ${prefix}/status`, { body: { state: "approved" } });
  api.route(`POST ${prefix}/options`, { body: { ...registration, ceremony: "fixture-registration" } });
  api.route(`POST ${prefix}/complete`, { status: 204 });
  await begin("Add a passkey");
  await screen.findByLabelText("Matching code");
  await tick(4000);
  const create = await screen.findByRole("button", { name: "Create a passkey" });
  expect(api.sent("POST", `${prefix}/options`)).toHaveLength(0);
  create.click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("prompt");
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
  cancelPrompt = false;
  screen.getByRole("button", { name: "Create a passkey" }).click();
  await setImmediate();
  const [start] = api.sent("POST", `${prefix}/start`);
  const [completed] = api.sent("POST", `${prefix}/complete`);
  expect(completed?.body).toEqual({
    id,
    purpose: "passkey",
    tab_proof: proofFrom(start?.body),
    ceremony: "fixture-registration",
    credential: {
      id: "AQI",
      rawId: "AQI",
      type: "public-key",
      response: { attestationObject: "Bw", clientDataJSON: "CA", transports: ["internal"] },
      clientExtensionResults: {},
    },
  });
  expect(api.navigations()).toEqual([`${location.origin}${next}`]);
});

test("cancelling a request discards a late approval and returns focus to sign-in", async () => {
  const { api } = open();
  const late = Promise.withResolvers<{ body: object }>();
  api.route(`POST ${prefix}/status`, () => late.promise);
  api.route(`POST ${prefix}/cancel`, { status: 204 });
  await begin();
  await screen.findByLabelText("Matching code");
  await tick(4000);
  const [poll] = api.sent("POST", `${prefix}/status`);
  screen.getByRole("button", { name: "Cancel request" }).click();
  const trigger = await screen.findByRole("button", { name: "Approve from another browser" });
  late.resolve({ body: { state: "approved" } });
  await setImmediate();
  expect(document.activeElement).toBe(trigger);
  expect(api.sent("POST", `${prefix}/cancel`).map(({ body }) => body)).toEqual([poll?.body]);
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
  expect(api.navigations()).toEqual([]);
});

test("the server deadline removes the QR code even while a status request is still waiting", async () => {
  const { api } = open();
  api.route(`POST ${prefix}/start`, startReply("session", 5));
  api.route(`POST ${prefix}/status`, () => new Promise(() => {}));
  await begin();
  await screen.findByLabelText("Matching code");
  await tick(4000);
  await tick(1000);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("expired");
  expect(screen.queryByLabelText("Matching code")).toBeNull();
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
});

test("an expired start response never presents the matching code", async () => {
  const { api } = open();
  api.route(`POST ${prefix}/start`, startReply("session", 0));
  await begin();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("expired");
  expect(screen.queryByLabelText("Matching code")).toBeNull();
});

test("an invalid start document is not a request the browser can poll", async () => {
  const { api } = open();
  const reply = startReply();
  api.route(`POST ${prefix}/start`, { ...reply, body: { ...reply.body, remaining_ms: "not a duration" } });
  await begin();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("unavailable");
  expect(screen.queryByLabelText("Matching code")).toBeNull();
  expect(api.sent("POST", `${prefix}/status`)).toHaveLength(0);
});

test("a QR for a different origin is not offered, but the local matching code works", async () => {
  const { api } = open();
  const reply = startReply();
  api.route(`POST ${prefix}/start`, {
    ...reply,
    body: { ...reply.body, qr: startReply("session", 300, "https://other.invalid").body.qr },
  });
  await begin();
  expect((await screen.findByLabelText("Matching code")).textContent).toBe(code);
  expect(screen.queryByRole("link", { name: "Open the approval page on another browser" })).toBeNull();
});

test("a refusal on the approving browser stops the request without signing in", async () => {
  const { api } = open();
  api.route(`POST ${prefix}/status`, { body: { state: "denied" } });
  await begin();
  await screen.findByLabelText("Matching code");
  await tick(4000);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("denied");
  expect(screen.queryByLabelText("Matching code")).toBeNull();
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
});

test("revoking an approval before completion does not navigate into the workshop", async () => {
  const { api } = open();
  api.route(`POST ${prefix}/status`, { body: { state: "approved" } });
  api.route(`POST ${prefix}/complete`, { status: 410 });
  await begin();
  await screen.findByLabelText("Matching code");
  await tick(4000);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("approval-ended");
  expect(api.navigations()).toEqual([]);
});

test("a passkey request can be cancelled after approval instead of enrolling", async () => {
  passkeyBrowser();
  const { api } = open();
  api.route(`POST ${prefix}/start`, startReply("passkey"));
  api.route(`POST ${prefix}/status`, { body: { state: "approved" } });
  api.route(`POST ${prefix}/cancel`, { status: 204 });
  await begin("Add a passkey");
  await screen.findByLabelText("Matching code");
  await tick(4000);
  await screen.findByRole("button", { name: "Create a passkey" });
  screen.getByRole("button", { name: "Cancel request" }).click();
  await screen.findByRole("button", { name: "Approve from another browser" });
  expect(api.sent("POST", `${prefix}/options`)).toHaveLength(0);
  expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(0);
});

test("temporary poll failures keep the original request and wait before retrying", async () => {
  const { api } = open();
  api.route(`POST ${prefix}/status`, { status: 503 });
  await begin();
  const field = await screen.findByLabelText("Matching code");
  await tick(4000);
  expect(field.textContent).toBe(code);
  await tick(7999);
  const attempts = () => api.sent("POST", `${prefix}/status`).map(({ body }) => body);
  expect(attempts()).toHaveLength(1);
  api.route(`POST ${prefix}/status`, { body: { state: "pending" } });
  await tick(1);
  expect(attempts()).toEqual([attempts()[0], attempts()[0]]);
  expect(screen.getByLabelText("Matching code")).toBe(field);
});

test.each([true, false])(
  "a lost completion reply checks the session once without resending (signed in: %s)",
  async (signedIn) => {
    const { api } = open();
    const completion = Promise.withResolvers<{ status: number }>();
    api.route(`POST ${prefix}/start`, startReply("session", 5));
    api.route(`POST ${prefix}/status`, { body: { state: "approved" } });
    api.route(`POST ${prefix}/complete`, () => completion.promise);
    const permissions = "/api/session/permissions";
    api.route(
      `GET ${permissions}`,
      signedIn ? { body: { profile: "ada", role: "admin", version: 1 } } : { status: 401 },
    );
    await begin();
    await screen.findByLabelText("Matching code");
    await tick(4000);
    await screen.findByRole("heading", { name: "Finishing sign-in" });
    await tick(1000);
    completion.resolve({ status: 503 });
    await setImmediate();
    expect(api.sent("GET", permissions)).toHaveLength(1);
    expect(api.sent("POST", `${prefix}/complete`)).toHaveLength(1);
    expect(api.navigations()).toEqual(signedIn ? [`${location.origin}${next}`] : []);
    if (!signedIn) {
      expect((await screen.findByRole("alert")).dataset["error"]).toBe("unavailable");
      expect(screen.getByRole("button", { name: "Back to sign-in" })).toBeInstanceOf(HTMLButtonElement);
    }
  },
);

test.each([
  [403, "wrong-workshop"],
  [409, "signed-in"],
  [410, "ended"],
  [429, "rate-limit"],
  [503, "unavailable"],
])("start refusal %i does not render a pairing code", async (status, error) => {
  const { api } = open();
  api.route(`POST ${prefix}/start`, { status });
  await begin();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(error);
  expect(screen.queryByLabelText("Matching code")).toBeNull();
  expect(api.navigations()).toEqual([]);
});
