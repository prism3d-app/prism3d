import { afterEach, expect, jest, mock, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { fireEvent, screen } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import { mountSignIn } from "../mount";

const registration = {
  publicKey: {
    challenge: "AAEC",
    rp: { id: "localhost", name: "Prism3D" },
    user: { id: "CQ", name: "Ada", displayName: "Ada" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  },
};
const buffer = (...values: number[]) => new Uint8Array(values).buffer;
const attestation = {
  id: "AQI",
  rawId: buffer(1, 2),
  type: "public-key",
  response: { attestationObject: buffer(7), clientDataJSON: buffer(8), getTransports: () => ["internal"] },
  getClientExtensionResults: () => ({}),
};

afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(navigator, "credentials");
  resetFakeApi();
});

function open(purpose: "setup" | "join") {
  jest.useFakeTimers();
  history.replaceState(null, "", "/login?next=/settings");
  const api = fakeApi({
    "GET /api/sign-in": { body: { hosted: true, passkeys: true, providers: [], setup: purpose === "setup" } },
    "POST /login/hosted/start": {
      status: 201,
      body: {
        id: "hosted-enrollment",
        review_url: "https://identity.example/approvals/show/new",
        comparison_code: "987654",
        expires_at: Math.floor(Date.now() / 1000) + 120,
      },
    },
    "POST /login/hosted/poll": { body: { registration } },
    "POST /login/hosted/complete": { body: { next: "/settings" } },
    "POST /login/hosted/cancel": { status: 204 },
  });
  mountSignIn(document.body);
  return api;
}

async function enroll(purpose: "setup" | "join") {
  if (purpose === "join") fireEvent.click(await screen.findByText("Have an invite code?"));
  const input = await screen.findByRole<HTMLInputElement>("textbox", {
    name: purpose === "setup" ? "Setup code" : "Invite code",
  });
  input.value = "LOCAL-CODE";
  screen.getByRole<HTMLInputElement>("textbox", { name: "Your name" }).value = "Ada";
  const submitter = screen.getByRole("button", {
    name: purpose === "setup" ? "Set up with GitHub" : "Join with GitHub",
  });
  submitter.click();
  submitter.click();
  await screen.findByRole("link", { name: "Open review in a new tab" });
  jest.advanceTimersByTime(2000);
  await setImmediate();
}

test.each(["setup", "join"] as const)(
  "%s requires an explicit local passkey after approval and completes with the original proof",
  async (purpose) => {
    const api = open(purpose);
    const create = mock(async (options: CredentialCreationOptions) => {
      expect(options.publicKey?.challenge).toEqual(new Uint8Array([0, 1, 2]));
      expect(options.publicKey?.user.id).toEqual(new Uint8Array([9]));
      return attestation;
    });
    Object.defineProperty(navigator, "credentials", { configurable: true, value: { create } });
    await enroll(purpose);
    const [start] = api.sent("POST", "/login/hosted/start");
    expect(start?.body).toEqual({
      provider: "github",
      remember: false,
      next: "/settings",
      tab_proof: expect.any(String),
      enrollment: { purpose, code: "LOCAL-CODE", name: "Ada" },
    });
    expect(api.sent("POST", "/login/join")).toHaveLength(0);
    expect(api.navigations()).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect([...new URL(location.href).searchParams]).toEqual([["next", "/settings"]]);

    const add = screen
      .getAllByRole<HTMLButtonElement>("button", { name: "Add a passkey" })
      .find((button) => !button.disabled);
    if (!add) throw new Error("Expected the enabled enrollment action");
    expect(document.activeElement).toBe(add);
    add.click();
    add.click();
    await setImmediate();
    expect(create).toHaveBeenCalledTimes(1);
    const [poll] = api.sent("POST", "/login/hosted/poll");
    expect(poll?.body).toEqual({ id: "hosted-enrollment", tab_proof: expect.any(String) });
    const [complete] = api.sent("POST", "/login/hosted/complete");
    if (!poll?.body || typeof poll.body !== "object") throw new Error("Expected a poll request");
    expect(complete?.body).toEqual({
      ...poll.body,
      credential: {
        id: "AQI",
        rawId: "AQI",
        type: "public-key",
        response: { attestationObject: "Bw", clientDataJSON: "CA", transports: ["internal"] },
        clientExtensionResults: {},
      },
    });
    expect(complete?.headers.get("X-Prism3D-Hosted-Action")).toBe("browser");
    expect(api.navigations()).toEqual([`${location.origin}/settings`]);
  },
);

test("cancelling enrollment aborts the passkey prompt and ignores an attestation received afterward", async () => {
  const api = open("setup");
  const credential = Promise.withResolvers<typeof attestation>();
  const create = mock((_options: CredentialCreationOptions) => credential.promise);
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { create } });
  await enroll("setup");
  screen.getByRole("button", { name: "Add a passkey" }).click();
  screen.getByRole("button", { name: "Cancel online sign-in" }).click();
  expect(create.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  await screen.findByText("Online sign-in cancelled.");
  credential.resolve(attestation);
  await setImmediate();
  expect(api.sent("POST", "/login/hosted/complete")).toEqual([]);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Set up with a passkey" }).disabled).toBe(false);
  expect(api.navigations()).toEqual([]);
});

test("hosted setup refuses a redirect in place of a local passkey challenge", async () => {
  const api = open("setup");
  api.route("POST /login/hosted/poll", { body: { next: "/settings" } });
  await enroll("setup");
  expect(screen.getByRole("alert").dataset["error"]).toBe("hosted-unavailable");
  expect(screen.queryByRole("button", { name: "Add a passkey" })).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("returning sign-in does not accept enrollment credentials", async () => {
  const api = open("join");
  (await screen.findByRole("button", { name: "Continue with Google" })).click();
  await screen.findByRole("link", { name: "Open review in a new tab" });
  jest.advanceTimersByTime(2000);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("hosted-unavailable");
  expect(api.sent("POST", "/login/hosted/complete")).toHaveLength(0);
  expect(api.navigations()).toEqual([]);
});

test("closing the passkey prompt permits an explicit retry without repeating provider approval", async () => {
  const api = open("setup");
  const create = mock(async () => null).mockImplementationOnce(async () => {
    throw new DOMException("", "NotAllowedError");
  });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { create } });
  await enroll("setup");
  screen.getByRole("button", { name: "Add a passkey" }).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("cancelled");
  const retry = screen.getByRole("button", { name: "Add a passkey" });
  expect(document.activeElement).toBe(retry);
  retry.click();
  await setImmediate();
  expect(create).toHaveBeenCalledTimes(2);
  expect(api.sent("POST", "/login/hosted/poll")).toHaveLength(1);
  expect(api.sent("POST", "/login/hosted/complete")).toHaveLength(0);
});

test("the Host can refuse completion even after provider approval and passkey creation", async () => {
  const api = open("join");
  api.route("POST /login/hosted/complete", { status: 403 });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { create: async () => attestation } });
  await enroll("join");
  screen
    .getAllByRole<HTMLButtonElement>("button", { name: "Add a passkey" })
    .find((button) => !button.disabled)
    ?.click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("hosted-refused");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Join with a passkey" }).disabled).toBe(false);
  expect(api.navigations()).toEqual([]);
});
