import { afterEach, expect, jest, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { fireEvent, within } from "@testing-library/dom";
import { cleanup, click, place, runtime, screen, settings, status } from "../../sign-in/__tests__/fixture";
import { SettingsLinkAccount } from "../section";

const path = "/api/session/hosted-links";
const reviewUrl = "https://identity.example/approvals/show/a177e2e0-7e59-4775-a1ba-4ac716a1964e?provider=google";
const challenge = "AQIDBA";
const profile = {
  id: "ada",
  name: "Ada",
  workshop_role: "user",
  access_version: 1,
  suspended: false,
  sign_ins: [],
  printer_ids: [],
  passkeys: [{ id: "key", label: "Phone", created_at: "2026-12-01T12:00:00Z", last_used_at: null }],
};
const originalCredentials = Object.getOwnPropertyDescriptor(navigator, "credentials");
const originalPublicKey = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  if (originalCredentials) Object.defineProperty(navigator, "credentials", originalCredentials);
  else Reflect.deleteProperty(navigator, "credentials");
  if (originalPublicKey) Object.defineProperty(globalThis, "PublicKeyCredential", originalPublicKey);
  else Reflect.deleteProperty(globalThis, "PublicKeyCredential");
});

async function advance(ms: number) {
  jest.advanceTimersByTime(ms);
  await setImmediate();
}

function started(expiry = 60, url = reviewUrl) {
  return Response.json(
    {
      id: "request",
      comparison_code: "CAB123",
      review_url: url,
      expires_at: Math.floor(Date.now() / 1000) + expiry,
    },
    { status: 201 },
  );
}

type Route = (request: RequestInit) => Response | Promise<Response>;

function open(routes: Record<string, Route> = {}, remembered = true) {
  jest.useFakeTimers();
  const navigate = jest.fn();
  const context = settings(
    async (url, init) => {
      const route = routes[url];
      if (route) return route(init);
      if (url === "/api/people?scope=self") return Response.json({ you: "ada", people: [profile], invites: [] });
      if (url === path) return Response.json({ links: [], fresh_local_proof: true });
      if (url === `${path}/start`) return started();
      return status(404);
    },
    { navigate },
    { role: "user", profile: "ada", version: 1, printer_ids: [] },
    remembered,
  );
  const element = new SettingsLinkAccount();
  element.provider = "google";
  element.settings = context;
  return { element: place(element), navigate, context };
}

function body(init: RequestInit): Record<string, unknown> {
  expect(init.method).toBe("POST");
  expect(init.mode).toBe("same-origin");
  expect(init.credentials).toBe("same-origin");
  expect(init.redirect).toBe("error");
  expect(init.cache).toBe("no-store");
  expect(new Headers(init.headers).get("X-Prism3D-Hosted-Action")).toBe("browser");
  expect(new Headers(init.headers).get("X-Filament-If-Profile")).toBe("ada");
  return JSON.parse(String(init.body));
}

async function review() {
  await click("Continue with Google");
  return screen.findByRole("link", { name: "Open review in a new tab" });
}

test("confirmation keeps the tab proof private and uses only the verified provider label", async () => {
  const writes: Record<string, unknown>[] = [];
  let linked = false;
  const { element } = open({
    [path]: () => Response.json({ links: linked ? [{ id: "link", provider: "github" }] : [], fresh_local_proof: true }),
    [`${path}/start`]: (init) => {
      writes.push(body(init));
      return started();
    },
    [`${path}/poll`]: (init) => {
      writes.push(body(init));
      linked = true;
      return Response.json({ linked: "link" });
    },
  });
  const session = runtime().session;
  await screen.findByRole("heading", { name: "Link Google?" });
  expect(writes).toEqual([]);
  const link = await review();
  expect(link.getAttribute("href")).toBe(reviewUrl);
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(document.activeElement).toBe(link);
  const proof = writes[0]?.["tab_proof"];
  if (typeof proof !== "string") throw new Error("Missing tab proof");
  expect(/^[A-Za-z0-9_-]{43}$/.test(proof)).toBe(true);
  expect(element.innerHTML).not.toContain(proof);
  expect(screen.getByText("CAB123")).toBeInstanceOf(HTMLElement);
  await advance(2000);
  expect((await screen.findByRole("status")).dataset["code"]).toBe("linked");
  const links = within(await screen.findByRole("list", { name: "Linked accounts" }));
  expect(links.getByRole("listitem", { name: "GitHub" })).toBeInstanceOf(HTMLLIElement);
  expect(links.queryByRole("listitem", { name: "Google" })).toBeNull();
  expect(runtime().session).toBe(session);
  expect(writes).toEqual([
    { provider: "google", tab_proof: proof },
    { id: "request", tab_proof: proof },
  ]);
});

test.each([true, false])(
  "a pending refresh never presents the old accounts as the link result (success: %s)",
  async (success) => {
    const next = Promise.withResolvers<Response>();
    let linked = false;
    open({
      [path]: () =>
        linked ? next.promise : Response.json({ links: [{ id: "old", provider: "github" }], fresh_local_proof: true }),
      [`${path}/poll`]: () => {
        linked = true;
        return Response.json({ linked: "new" });
      },
    });
    await review();
    await advance(2000);
    expect(screen.getByRole("status").dataset["code"]).toBe("linked");
    expect(screen.queryByRole("list", { name: "Linked accounts" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Updating linked accounts" })).toBeInstanceOf(HTMLProgressElement);
    next.resolve(
      success ? Response.json({ links: [{ id: "new", provider: "google" }], fresh_local_proof: true }) : status(503),
    );
    await setImmediate();
    expect(screen.queryByRole("progressbar")).toBeNull();
    if (success) expect(screen.getByRole("listitem", { name: "Google" })).toBeInstanceOf(HTMLLIElement);
    else expect(screen.getByRole("alert").dataset["code"]).toBe("linked_accounts_unread");
    expect(screen.queryByRole("listitem", { name: "GitHub" })).toBeNull();
  },
);

test("waiting obeys Retry-After and cancelling uses the initiating tab proof", async () => {
  const attempts: Record<string, unknown>[] = [];
  let cancellation: unknown;
  open({
    [`${path}/poll`]: (init) => {
      attempts.push(body(init));
      return attempts.length === 1 ? new Response(null, { status: 429, headers: { "Retry-After": "5" } }) : status(202);
    },
    [`${path}/cancel`]: (init) => {
      cancellation = body(init);
      return status(204);
    },
  });
  await review();
  await advance(2000);
  await advance(4999);
  expect(attempts).toHaveLength(1);
  await advance(1);
  expect(attempts).toHaveLength(2);
  await click("Cancel request");
  await setImmediate();
  expect(screen.getByRole("status").dataset["code"]).toBe("cancelled");
  expect(cancellation).toEqual(attempts[0]);
  await advance(5000);
  expect(attempts).toHaveLength(2);
  expect(screen.queryByRole("link")).toBeNull();
  await click("Try again");
  expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInstanceOf(HTMLButtonElement);
});

test("a conflict does not expose another person's private details or retry", async () => {
  const untrusted = "other-owner-fixture";
  const { element } = open({
    [`${path}/poll`]: () => Response.json({ code: "link_conflict", error: untrusted }, { status: 409 }),
  });
  await review();
  await advance(2000);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("link_conflict");
  expect(element.textContent).not.toContain(untrusted);
  expect(screen.queryByRole("link")).toBeNull();
});

test.each([
  [410, "ended"],
  [403, "refused"],
  [429, "busy"],
  [503, "unavailable"],
] as const)("start refusal %i leaves no review link", async (http, expected) => {
  open({ [`${path}/start`]: () => status(http) });
  await click("Continue with Google");
  await setImmediate();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(expected);
  expect(screen.queryByRole("link")).toBeNull();
});

test.each([() => started(-1), () => started(1)])("expired approvals stop before another poll", async (start) => {
  let polled = false;
  open({
    [`${path}/start`]: start,
    [`${path}/poll`]: () => {
      polled = true;
      return status(202);
    },
  });
  await click("Continue with Google");
  await setImmediate();
  await advance(3000);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("ended");
  expect(screen.queryByRole("link")).toBeNull();
  expect(polled).toBe(false);
});

test.each([
  () => started(30, "http://identity.example/untrusted"),
  () => Response.json({}, { status: 201 }),
  () => Response.json({ code: "unexpected" }, { status: 422 }),
  () => Promise.reject(new Error("Offline")),
])("an unavailable or malformed handoff never offers an external destination", async (start) => {
  open({ [`${path}/start`]: start });
  await click("Continue with Google");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  expect(screen.queryByRole("link")).toBeNull();
});

test("a shared browser cannot start approval from a bookmark", async () => {
  open({}, false);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("shared");
  expect(screen.queryByRole("button")).toBeNull();
});

test("an invalid poll response does not report a successful link", async () => {
  open({ [`${path}/poll`]: () => Response.json({ next: "/" }) });
  await review();
  await advance(2000);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  expect(screen.queryByRole("status")).toBeNull();
});

test.each([
  [() => status(404), "not_available"],
  [() => Response.json({ links: [{ id: "one", provider: "google" }], fresh_local_proof: true }), "not_available"],
  [() => Response.json({ links: [] }), "unread"],
] as const)("a missing or changed provider never starts an operation", async (read, code) => {
  open({ [path]: read });
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(code);
  expect(screen.queryByRole("button")).toBeNull();
});

test("a profile with no local passkey needs one before linking", async () => {
  open({
    "/api/people?scope=self": () => Response.json({ you: "ada", people: [{ ...profile, passkeys: [] }], invites: [] }),
  });
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("no_passkey");
  expect(screen.queryByRole("button")).toBeNull();
});

test("cancelling before approval returns to the profile without a provider visit", async () => {
  const { navigate } = open();
  await click("Cancel");
  expect(navigate).toHaveBeenCalledWith("/settings?view=your-sign-in");
});

test("replacing the session ignores an in-flight start and discards the secret review", async () => {
  const reply = Promise.withResolvers<Response>();
  const { element, context } = open({ [`${path}/start`]: () => reply.promise });
  await click("Continue with Google");
  await screen.findByRole("status");
  const session = { ...context.session, epoch: 2 };
  runtime().setSession(session);
  element.settings = { ...context, session };
  reply.resolve(started());
  await screen.findByRole("button", { name: "Continue with Google" });
  expect(screen.queryByRole("link")).toBeNull();
});

test("leaving the page erases the review and prevents further polling", async () => {
  const poll = jest.fn(() => status(202));
  open({ [`${path}/poll`]: poll });
  await review();
  window.dispatchEvent(new Event("pagehide"));
  await advance(5000);
  expect(screen.queryByRole("link")).toBeNull();
  expect(poll).not.toHaveBeenCalled();
});

function passkey() {
  class Key {
    static parseRequestOptionsFromJSON(options: PublicKeyCredentialRequestOptionsJSON) {
      return { ...options, challenge: Uint8Array.from(atob(options.challenge), (c) => c.charCodeAt(0)) };
    }
    toJSON() {
      return { id: "assertion", type: "public-key" };
    }
  }
  const get = jest.fn(async () => new Key());
  Object.defineProperty(globalThis, "PublicKeyCredential", { configurable: true, value: Key });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { get } });
  return get;
}

test("stale local proof invokes the passkey prompt without signing out or replacing the profile", async () => {
  const prompt = passkey();
  const writes: Record<string, unknown>[] = [];
  open({
    [path]: () => Response.json({ fresh_local_proof: false, links: [] }),
    [`${path}/options`]: (init) => {
      writes.push(body(init));
      return Response.json({ publicKey: { challenge }, ceremony: "one-use" });
    },
    [`${path}/start`]: (init) => {
      writes.push(body(init));
      return started();
    },
  });
  const session = runtime().session;
  await click("Continue with Google");
  expect(writes).toEqual([]);
  await click("Use a passkey");
  await setImmediate();
  await screen.findByRole("link");
  expect(prompt).toHaveBeenCalledWith(
    expect.objectContaining({ publicKey: { challenge: new Uint8Array([1, 2, 3, 4]) } }),
  );
  expect(writes[1]).toEqual({
    ...writes[0],
    proof: { ceremony: "one-use", credential: { id: "assertion", type: "public-key" } },
  });
  expect(runtime().session).toBe(session);
});

test.each([
  () => Response.json({ ceremony: "one-use", publicKey: { challenge } }),
  () => Response.json({ ceremony: "one-use", publicKey: {} }),
  () => Response.json({}),
  () => Response.json({ code: "local_proof" }, { status: 422 }),
])("expired proof requires a new local prompt; cancellation or refusal cannot start approval", async (options) => {
  const prompt = passkey();
  prompt.mockRejectedValueOnce(new DOMException("Cancelled", "NotAllowedError"));
  const start = jest.fn(() => Response.json({ code: "local_proof" }, { status: 422 }));
  open({ [`${path}/start`]: start, [`${path}/options`]: options });
  await click("Continue with Google");
  await click("Use a passkey");
  await setImmediate();
  expect(start).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").dataset["code"]).toBe("local_proof");
  expect(screen.queryByRole("link")).toBeNull();
});

test("an ambiguous cancel never announces cancellation or accepts a late poll", async () => {
  const pending = Promise.withResolvers<Response>();
  const polled = Promise.withResolvers<void>();
  open({
    [`${path}/poll`]: () => {
      polled.resolve();
      return pending.promise;
    },
    [`${path}/cancel`]: () => status(410),
  });
  await review();
  await advance(2000);
  await polled.promise;
  fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
  pending.resolve(Response.json({ linked: "old" }));
  await setImmediate();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  expect(screen.queryByRole("status")).toBeNull();
});
