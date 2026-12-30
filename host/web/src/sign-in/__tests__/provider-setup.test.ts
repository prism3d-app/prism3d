import { afterEach, expect, mock, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { isInaccessible, screen, waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import type { SignInChoices } from "../flow";
import { mountSignIn } from "../mount";
import { attestation, passkeyBrowser, registration, resetPasskeyBrowser } from "./passkey-browser";

const setup = "02822ecf-a8a6-4fee-9995-eed156911372";
const callback = `?setup=${setup}&next=%2Fsettings%3Fcategory%3Dgeneral`;
const choices: SignInChoices = { setup: true, passkeys: true, providers: [{ id: "one", name: "One" }] };
const path = "/login/passkey/setup";
const options = `${path}/options`;
const action = { name: "Make a passkey" };
const confirmed = { name: "Add a passkey on this browser" };

afterEach(resetFakeApi);
afterEach(resetPasskeyBrowser);

function open(query = callback, overrides: Partial<SignInChoices> = {}) {
  history.replaceState(null, "", `/login${query}`);
  const api = fakeApi({
    "GET /api/sign-in": { body: { ...choices, ...overrides } },
    [`POST ${options}`]: { body: registration },
    [`POST ${path}`]: { status: 204 },
  });
  const element = mountSignIn(document.body);
  return { api, element };
}

test("the Host must confirm this tab's setup before an explicit click can create the first passkey", async () => {
  const create = mock(async (_input: CredentialCreationOptions) => attestation);
  passkeyBrowser(create);
  const { api } = open();
  const pending = Promise.withResolvers<{ body: typeof registration }>();
  const start = mock((_request: unknown, _init?: RequestInit) => pending.promise);
  const finish = mock((_request: unknown, _init?: RequestInit) => ({ status: 204 }));
  api.route(`POST ${options}`, start);
  api.route(`POST ${path}`, finish);
  await setImmediate();
  expect(api.sent("POST", options).map(({ body, query }) => [body, query])).toEqual([[{ setup }, ""]]);
  expect(screen.queryByRole("heading", confirmed)).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();

  pending.resolve({ body: registration });
  const button = await screen.findByRole<HTMLButtonElement>("button", action);
  expect(screen.getByRole("heading", confirmed)).toBeInstanceOf(HTMLHeadingElement);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(create).not.toHaveBeenCalled();
  expect(api.navigations()).toEqual([]);
  button.click();
  button.click();
  // No await before the prompt: browsers may require transient user activation.
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]?.[0].publicKey?.challenge).toEqual(new Uint8Array([0, 1, 2]));
  await waitFor(() => expect(api.navigations()).toEqual([`${location.origin}/settings?category=general`]));
  for (const init of [start.mock.calls[0]?.[1], finish.mock.calls[0]?.[1]]) {
    expect(init).toMatchObject({ credentials: "same-origin", mode: "same-origin", redirect: "error" });
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
  }
  expect(api.sent("POST", path).map(({ body }) => body)).toEqual([
    {
      credential: {
        id: "AQI",
        rawId: "AQI",
        type: "public-key",
        response: { attestationObject: "Bw", clientDataJSON: "CA", transports: ["internal"] },
        clientExtensionResults: {},
      },
    },
  ]);
});

test.each(["origin", "insecure", "unsupported", "no-create"])(
  "a first Admin cannot start or resume setup without passkeys (%s), even with providers",
  async (missing) => {
    passkeyBrowser();
    if (missing === "insecure") Object.defineProperty(window, "isSecureContext", { value: false });
    if (missing === "unsupported") Reflect.deleteProperty(window, "PublicKeyCredential");
    if (missing === "no-create") Reflect.deleteProperty(navigator, "credentials");
    const query = missing === "origin" || missing === "unsupported" ? "" : callback;
    const { api } = open(query, { passkeys: missing !== "origin", hosted: true });
    await screen.findByRole("heading", { name: "Set up this workshop" });
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryAllByRole("link")).toEqual([]);
    const notice = screen.getByRole("status");
    const guidance = Array.from(notice.children, (part) => ({
      consequence: part.getAttribute("data-consequence"),
      recovery: part.getAttribute("data-recovery"),
      readable: !isInaccessible(part) && !!part.textContent?.trim(),
    }));
    expect(guidance).toEqual([
      { consequence: "setup-code-unused", recovery: null, readable: true },
      { consequence: null, recovery: "open-secure-address-on-personal-device", readable: true },
    ]);
    expect(api.sent("POST", options)).toEqual([]);
    expect(api.navigations()).toEqual([]);
  },
);

test("a callback at a different address sends only a safe destination to the canonical address", async () => {
  passkeyBrowser();
  const { api } = open(callback, { address: "https://workshop.example" });
  const link = await screen.findByRole("link", { name: "Go to workshop.example" });
  expect(link.getAttribute("href")).toBe("https://workshop.example/login?next=%2Fsettings%3Fcategory%3Dgeneral");
  expect(api.sent("POST", options)).toEqual([]);
});

test("a competing setup already finished: ignore the callback and offer returning sign-in", async () => {
  passkeyBrowser();
  const { api } = open(callback, { setup: false });
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(api.sent("POST", options)).toEqual([]);
});

test.each(["?setup=not-a-uuid", `?setup=${setup}&setup=${setup}`])(
  "an ambiguous or malformed setup reference cannot select a pending account: %s",
  async (query) => {
    passkeyBrowser();
    const { api } = open(query);
    expect((await screen.findByRole("alert")).dataset["error"]).toBe("code");
    expect(api.sent("POST", options)).toEqual([]);
    expect(screen.queryByRole("heading", confirmed)).toBeNull();
  },
);

test.each([
  { status: 409, body: { error: "code" }, error: "code" },
  { status: 403, body: { error: "denied" }, error: "denied" },
  { status: 503, body: { error: "unexpected" }, error: "unavailable" },
  { status: 200, body: { publicKey: {} }, error: "unavailable" },
])("an unusable setup challenge ($status) never confirms the account and offers a fresh start", async (reply) => {
  passkeyBrowser();
  const { api } = open();
  api.route(`POST ${options}`, reply);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(reply.error);
  expect(screen.queryByRole("heading", confirmed)).toBeNull();
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(screen.getByRole("link", { name: "Start over" }).getAttribute("href")).toBe(
    "/login?next=%2Fsettings%3Fcategory%3Dgeneral",
  );
  expect(api.navigations()).toEqual([]);
});

test("cancelling allows an explicit retry with fresh options and no unsafe return", async () => {
  const create = mock(async (_input: CredentialCreationOptions) => attestation).mockImplementationOnce(async () => {
    throw new DOMException("", "NotAllowedError");
  });
  passkeyBrowser(create);
  const { api } = open(`?setup=${setup}&next=//other.example`);
  const make = await screen.findByRole("button", action);
  api.route(`POST ${options}`, { body: { publicKey: { ...registration.publicKey, challenge: "AQI" } } });
  make.click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("cancelled");
  expect(api.sent("POST", path)).toEqual([]);
  expect(api.navigations()).toEqual([]);
  const retry = screen.getByRole("button", action);
  expect(document.activeElement).toBe(retry);
  retry.click();
  expect(create.mock.calls[1]?.[0].publicKey?.challenge).toEqual(new Uint8Array([1, 2]));
  await waitFor(() => expect(api.navigations()).toEqual([`${location.origin}/`]));
});

test("an expired setup or a different tab's proof prevents retry after cancellation", async () => {
  passkeyBrowser();
  const { api } = open();
  const make = await screen.findByRole("button", action);
  api.route(`POST ${options}`, { status: 409, body: { error: "code" } });
  make.click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("code");
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(screen.queryByRole("heading", confirmed)).toBeNull();
  expect(api.sent("POST", path)).toEqual([]);
});

test("a browser that refuses passkey creation allows starting over without sending a credential", async () => {
  passkeyBrowser(async () => {
    throw new DOMException("", "NotSupportedError");
  });
  const { api } = open();
  (await screen.findByRole("button", action)).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("browser");
  expect(screen.getByRole("link", { name: "Start over" })).toBeInstanceOf(HTMLAnchorElement);
  expect(api.sent("POST", path)).toEqual([]);
});

test.each([
  { status: 409, error: "code" },
  { status: 403, error: "denied" },
  { status: 503, error: "unavailable" },
  { status: 200, error: "unavailable" },
])("a stale or failed commit ($status) cannot sign in or repeat the attestation", async ({ status, error }) => {
  passkeyBrowser(async () => attestation);
  const { api } = open();
  api.route(`POST ${path}`, { status, body: status === 200 ? {} : { error } });
  (await screen.findByRole("button", action)).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(error);
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(screen.getByRole("link", { name: "Start over" })).toBeInstanceOf(HTMLAnchorElement);
  expect(api.navigations()).toEqual([]);
});

test("leaving during a prompt aborts it and discards a late credential", async () => {
  const pending = Promise.withResolvers<typeof attestation>();
  const create = mock((_input: CredentialCreationOptions) => pending.promise);
  passkeyBrowser(create);
  const { api } = open();
  (await screen.findByRole("button", action)).click();
  window.dispatchEvent(new Event("pagehide"));
  expect(create.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  pending.resolve(attestation);
  await setImmediate();
  expect(api.sent("POST", path)).toEqual([]);
  expect(api.navigations()).toEqual([]);
});

test("a history restore checks whether setup is still due instead of accepting a stale completion", async () => {
  passkeyBrowser(async () => attestation);
  const { api } = open();
  const pending = Promise.withResolvers<{ status: number }>();
  const finish = mock((_request: unknown, _init?: RequestInit) => pending.promise);
  api.route(`POST ${path}`, finish);
  (await screen.findByRole("button", action)).click();
  await setImmediate();
  window.dispatchEvent(new Event("pagehide"));
  expect(finish.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  api.route("GET /api/sign-in", { body: { ...choices, setup: false } });
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  pending.resolve({ status: 204 });
  await setImmediate();
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("a late options response cannot replace returning sign-in after remount", async () => {
  passkeyBrowser();
  const { element, api } = open();
  const pending = Promise.withResolvers<{ body: typeof registration }>();
  const start = mock((_request: unknown, _init?: RequestInit) => pending.promise);
  api.route(`POST ${options}`, start);
  await setImmediate();
  element.remove();
  expect(start.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  api.route("GET /api/sign-in", { body: { ...choices, setup: false } });
  document.body.append(element);
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  pending.resolve({ body: registration });
  await setImmediate();
  expect(screen.queryByRole("button", action)).toBeNull();
  expect(api.navigations()).toEqual([]);
});
