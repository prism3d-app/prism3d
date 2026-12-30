import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { FetchApi } from "@prism3d/shared/runtime";
import {
  cleanup,
  click,
  enter,
  place,
  runtime,
  screen,
  settings,
  signInReturn,
  status,
  submit,
} from "../../sign-in/__tests__/fixture";
import { SettingsApproveBrowser } from "../section";

const root = "/api/session/pairing";
const code = "ABCD-2345";
const handle = "00000000-0000-4000-8000-000000000001";
const originalKey = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");
const originalCredentials = Object.getOwnPropertyDescriptor(navigator, "credentials");

beforeEach(() => setSystemTime(new Date("2030-03-08T12:00:00Z")));

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  setSystemTime();
  if (originalKey) Object.defineProperty(globalThis, "PublicKeyCredential", originalKey);
  else Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  if (originalCredentials) Object.defineProperty(navigator, "credentials", originalCredentials);
  else Reflect.deleteProperty(navigator, "credentials");
});

function review(overrides: object = {}) {
  return Response.json({
    review: handle,
    code,
    purpose: "passkey",
    origin: window.location.origin,
    expires_at: "2026-12-30T12:05:00Z",
    remaining_ms: 300_000,
    options: { publicKey: { challenge: "AQI", allowCredentials: [{ id: "AQ", type: "public-key" }] } },
    ...overrides,
  });
}

function open(fetch: FetchApi, { scan, remembered = true }: { scan?: string; remembered?: boolean } = {}) {
  const section = new SettingsApproveBrowser();
  const navigate = jest.fn();
  section.settings = settings(fetch, { navigate }, undefined, remembered);
  section.code = scan;
  return { section: place(section), navigate };
}

async function typeCode() {
  await screen.findByRole("textbox", { name: "Matching code" });
  enter("Matching code", code);
  await submit("Continue");
}

function passkey(prompt: Promise<unknown> = Promise.resolve()) {
  const answer = { id: "AQ", type: "public-key" };
  class Credential {
    static parseRequestOptionsFromJSON(options: PublicKeyCredentialRequestOptionsJSON) {
      expect(options.challenge).toBe("AQI");
      expect(options.allowCredentials).toEqual([{ id: "AQ", type: "public-key" }]);
      return options;
    }
    toJSON() {
      return answer;
    }
  }
  const get = jest.fn(async () => {
    await prompt;
    return new Credential();
  });
  Object.defineProperty(globalThis, "PublicKeyCredential", { configurable: true, value: Credential });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { get } });
  return { answer, get };
}

test("the scanned code selects a review but only a fresh passkey assertion approves it", async () => {
  const { answer, get } = passkey();
  const writes: Array<{ path: string; body: unknown }> = [];
  const { section } = open(
    async (path, request) => {
      expect(new Headers(request.headers).get("X-Workshop-Pairing")).toBe("browser");
      expect(new Headers(request.headers).get("X-Filament-If-Profile")).toBe("ada");
      writes.push({ path, body: JSON.parse(String(request.body)) });
      return path === `${root}/review` ? review() : status(204);
    },
    { scan: code },
  );
  await screen.findByRole("heading", { name: "Check before you approve" });
  expect(writes).toEqual([{ path: `${root}/review`, body: { code } }]);
  expect(screen.getByText(window.location.origin)).toBeTruthy();
  expect(screen.getByLabelText("Browser approval details").dataset["purpose"]).toBe("passkey");
  expect(get).not.toHaveBeenCalled();
  expect(section.innerHTML).not.toContain(handle);
  await click("Approve with your passkey");
  await screen.findByRole("heading", { name: "Approved" });
  expect(writes[1]).toEqual({ path: `${root}/approve`, body: { review: handle, credential: answer } });
});

test("without a confirmation passkey a personal browser can still deny", async () => {
  const writes: Record<string, unknown>[] = [];
  open(async (path, request) => {
    if (path === `${root}/review`) return review({ options: null, purpose: "session" });
    writes.push(JSON.parse(String(request.body)));
    return status(204);
  });
  await typeCode();
  await screen.findByRole("heading", { name: "Check before you approve" });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve with your passkey" }).disabled).toBe(true);
  await click("Deny");
  await screen.findByRole("heading", { name: "Denied" });
  expect(writes).toEqual([{ review: handle }]);
});

test("a shared browser cannot look up even a scanned code", async () => {
  const lookup = jest.fn(async () => review());
  open(lookup, { scan: code, remembered: false });
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("personal_required");
  expect(lookup).not.toHaveBeenCalled();
});

test("a review for another workshop returns focus to the matching code instead of opening a prompt", async () => {
  open(async () => review({ origin: "https://other.invalid" }));
  await typeCode();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("wrong-address");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Matching code" }));
  expect(screen.queryByRole("button", { name: "Approve with your passkey" })).toBeNull();
});

test("an expired review does not offer a decision", async () => {
  jest.useFakeTimers();
  setSystemTime(new Date("2030-03-08T12:00:00Z"));
  open(async () => review({ remaining_ms: 1000 }));
  await typeCode();
  await screen.findByRole("heading", { name: "Check before you approve" });
  jest.advanceTimersByTime(1000);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("ended");
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

test("a replacement scan never displays an earlier lookup that finishes late", async () => {
  const old = Promise.withResolvers<Response>();
  const newReview = Promise.withResolvers<Response>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const { section } = open(
    async (_path, request) => {
      if (JSON.parse(String(request.body)).code === code) {
        first.resolve();
        return old.promise;
      }
      second.resolve();
      return newReview.promise;
    },
    { scan: code },
  );
  await first.promise;
  section.code = "WXYZ-6789";
  await section.updateComplete;
  old.resolve(review());
  await second.promise;
  expect(screen.queryByLabelText("Browser approval details")).toBeNull();
  newReview.resolve(review({ code: "WXYZ-6789", purpose: "session" }));
  expect((await screen.findByLabelText("Browser approval details")).dataset["purpose"]).toBe("session");
  expect(screen.getByText("WXYZ-6789").textContent).toBe("WXYZ-6789");
});

test.each(["leave", "expire"])("a late passkey prompt cannot approve after %s", async (change) => {
  const prompt = Promise.withResolvers<void>();
  const { get } = passkey(prompt.promise);
  const approval = jest.fn(async () => status(204));
  const { section } = open(async (path) => (path === `${root}/review` ? review() : approval()));
  await typeCode();
  await click("Approve with your passkey");
  await setImmediate();
  expect(get).toHaveBeenCalledTimes(1);
  if (change === "leave") section.remove();
  else {
    runtime().setSession(null);
    section.requestUpdate();
    await section.updateComplete;
  }
  prompt.resolve();
  await setImmediate();
  expect(approval).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Approved" })).toBeNull();
});

test("a lost session returns to sign-in without putting the entered code in the return URL", async () => {
  const address = "/settings?view=approve-browser";
  const destination = await signInReturn(address, async () => {
    open(async () => status(401));
    await typeCode();
  });
  expect(destination).toBe(`/login?next=${encodeURIComponent(address)}`);
});

test("a lost decision reply is not retried automatically", async () => {
  const approve = jest.fn(async () => {
    throw new Error("Connection closed");
  });
  passkey();
  open(async (path) => (path === `${root}/review` ? review() : approve()));
  await typeCode();
  await click("Approve with your passkey");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  expect(approve).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Approve with your passkey" })).toBeNull();
});

test.each([
  [403, "wrong-address"],
  [410, "ended"],
  [429, "rate-limit"],
  [503, "unavailable"],
])("a %i refusal can be retried with a new lookup", async (http, problem) => {
  let retry = false;
  open(async () => (retry ? review() : status(http)));
  await typeCode();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(problem);
  retry = true;
  await typeCode();
  await screen.findByRole("heading", { name: "Check before you approve" });
});
