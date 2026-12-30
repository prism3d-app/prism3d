import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import type { SignInChoices } from "../flow";
import { mountSignIn } from "../mount";
import type { Product } from "../product";
import { passkeyBrowser, resetPasskeyBrowser } from "./passkey-browser";

afterEach(resetFakeApi);
afterEach(resetPasskeyBrowser);

const provider = { id: "workshop", name: "Workshop" };
const other = { id: "forge", name: "Forge" };
const choices = { passkeys: false, providers: [provider], setup: false } satisfies SignInChoices;

function open(query = "", options: Partial<SignInChoices> = {}, product?: Product) {
  window.history.replaceState(null, "", `/login${query}`);
  const api = fakeApi({ "GET /api/sign-in": { body: { ...choices, ...options } } });
  const root = document.createElement("div");
  document.body.append(root);
  const element = mountSignIn(root, product);
  return { api, element };
}

function providerUrl(link: HTMLElement) {
  return new URL(link.getAttribute("href") ?? "", window.location.origin);
}

test.each([
  "/workspace",
  "/workspace/library",
  "/workspace/discover?source=search",
  "/workspace/library/import?source=listing",
  "/workspace/library/projects/part%201?from=bookmark",
  "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
  "/workspace/cad",
  "/workspace/slicer",
])("a protected destination at %s preserves the exact local return", async (next) => {
  const { element } = open(`?next=${encodeURIComponent(next)}`, { providers: [provider, other] });
  const link = await screen.findByRole("link", { name: "Continue with Workshop" });
  expect(screen.queryByRole("link", { name: "Back to workshop" })).toBeNull();
  expect(providerUrl(link).searchParams.get("next")).toBe(next);
  expect(element.shadowRoot).toBeNull();
});

test.each([
  "/printers/queue",
  "/printers/queue/uploads",
  "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
])("names Print queue for its protected page %s", async (next) => {
  open(`?next=${encodeURIComponent(next)}`, { providers: [provider, other] });
  await screen.findByText("Sign in to continue to Print queue.");
});

test("Workspace sign-in names its standalone product and keeps the Library bookmark", async () => {
  const next = "/workspace/library?view=files";
  open(`?next=${encodeURIComponent(next)}`, { providers: [provider, other] }, "workspace");
  const link = await screen.findByRole("link", { name: "Continue with Workshop" });
  expect(providerUrl(link).searchParams.get("next")).toBe(next);
  expect(screen.getByText("Workspace by Prism3D", { exact: true })).toBeTruthy();
  expect(screen.getByText("Sign in to continue to Library.")).toBeTruthy();
});

test("Workspace explains its sign-in address without naming a workshop", async () => {
  open("", { passkeys: true, address: "https://workspace.example" }, "workspace");
  await screen.findByRole("heading", { name: "Open Workspace at workspace.example" });
});

test.each(["?view=files", "?view=files#revision-in-next"])(
  "sign-in drops browser and supplied fragments for %s",
  async (suffix) => {
    const project = "/workspace/library/projects/clip";
    open(`?next=${encodeURIComponent(project + suffix)}#revision-in-browser`, { providers: [provider, other] });
    const link = await screen.findByRole("link", { name: "Continue with Workshop" });
    expect(providerUrl(link).searchParams.get("next")).toBe(`${project}?view=files`);
    expect(location.hash).toBe("");
  },
);

test.each([
  { status: 503, body: null },
  { status: 200, body: { ...choices, providers: [{ id: "incomplete" }] } },
])("a failed or malformed choices response exposes neither workshop navigation nor a partial form", async (reply) => {
  window.history.replaceState(null, "", "/login?next=/workspace/library");
  const api = fakeApi({ "GET /api/sign-in": reply });
  mountSignIn(document.body);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("choices-unavailable");
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("the only usable provider receives the requested return path without an intermediate form", async () => {
  const { api } = open("?next=%2Fsettings%3Fcategory%3Dfilament");
  await waitFor(() =>
    expect(api.navigations()).toEqual(["/login/start?provider=workshop&next=%2Fsettings%3Fcategory%3Dfilament"]),
  );
});

test("local setup shows the current origin without the return path or any credential", async () => {
  passkeyBrowser();
  open("?next=%2Fsettings", { providers: [], passkeys: true, setup: true, address: location.origin });
  await screen.findByRole("button", { name: "Set up with a passkey" });
  expect(screen.getByText(location.origin).textContent).toBe(location.origin);
});

test.each([
  ["?stay=1", "signed-out"],
  ["?next=%2Fsettings&error=session-ended", "session-ended"],
] as const)("the local return card explains %s without asking for a profile", async (query, reason) => {
  open(query, { providers: [], passkeys: true });
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  const notice = screen.getByRole("status");
  expect(notice.dataset["session"]).toBe(reason);
  expect(notice.textContent?.trim().length).toBeGreaterThan(0);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Have an invite code?").closest("details")?.open).toBe(false);
  expect(screen.getByText("Adding a device?").closest("details")?.open).toBe(false);
});

test("staying on the login page is not by itself a sign-out confirmation", async () => {
  open("?stay=1&next=%2Fsettings", { providers: [], passkeys: true });
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  expect(screen.queryByRole("status")).toBeNull();
});

test.each([
  ["?error=denied", "denied", false],
  ["?error=unknown", "unknown", true],
  ["?error=code", "code", true],
  ["?error=name", "name", true],
  ["?stay", null, false],
  ["?error=unrecognized", null, false],
] as const)("keeps sign-in available with %s instead of retrying the provider", async (query, error, expanded) => {
  const { api } = open(query);
  await screen.findByRole("link", { name: "Continue with Workshop" });
  expect(screen.getByText("Have an invite code?").closest("details")?.open).toBe(expanded);
  expect(screen.queryByRole("alert")?.getAttribute("data-error") ?? null).toBe(error);
  expect(api.navigations()).toEqual([]);
});

test("offers a passkey before the configured providers, each with the requested return path", async () => {
  open("?next=/settings", { passkeys: true, providers: [provider, other] });
  const passkey = await screen.findByRole("button", { name: "Sign in with a passkey" });
  const links = screen.getAllByRole("link", { name: /Continue with/ });
  expect(links.map((link) => providerUrl(link).searchParams.get("provider"))).toEqual(["workshop", "forge"]);
  expect(links.map((link) => providerUrl(link).searchParams.get("next"))).toEqual(["/settings", "/settings"]);
  for (const link of links) {
    expect(passkey.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  }
});

test.each([
  [undefined, "Set up this workshop", "/workspace/library"],
  ["filament", "Set up Filament", "/workspace/library"],
] as const)(
  "uses the native provider setup form for %s without asking for a password",
  async (product, title, next) => {
    passkeyBrowser();
    const { api } = open(`?next=${next}`, { setup: true, passkeys: true }, product);
    await screen.findByRole("heading", { name: title });
    const setup = screen.getByRole("button", { name: "Set up with Workshop" });
    if (!(setup instanceof HTMLButtonElement) || !setup.form) throw new Error("Expected the provider setup form");
    const { form } = setup;
    expect(form.method).toBe("post");
    expect(form.getAttribute("action")).toBe("/login/join");
    expect([...new FormData(form).keys()]).toEqual(["next", "code", "name"]);
    expect(new FormData(form).get("next")).toBe(next);
    expect([setup.name, setup.value]).toEqual(["provider", "workshop"]);
    expect(within(form).getByRole("textbox", { name: "Setup code" })).toBeInstanceOf(HTMLInputElement);
    expect(within(form).getByRole("textbox", { name: "Your name" })).toBeInstanceOf(HTMLInputElement);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Set up with a passkey" }).disabled).toBe(false);
    expect(screen.queryByRole("link", { name: "Back to workshop" })).toBeNull();
    expect(fireEvent(form, new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: setup }))).toBe(
      true,
    );
    expect(api.sent("POST", "/login/passkey/setup/options")).toEqual([]);
    expect(api.navigations()).toEqual([]);
  },
);

test("when neither passkeys nor providers are available there is no sign-in or setup form", async () => {
  open("", { providers: [], setup: true });
  await screen.findByRole("heading", { name: "Set up this workshop" });
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

test("the canonical workshop address is offered instead of passkeys at an alternate address", async () => {
  const { api } = open("?next=%2Fsettings&code=private#clients", {
    address: "http://localhost:8080",
    hosted: true,
    passkeys: true,
    setup: true,
  });
  const link = await screen.findByRole("link", { name: "Go to localhost:8080" });
  expect(link.getAttribute("href")).toBe("http://localhost:8080/login?next=%2Fsettings");
  expect(screen.queryByRole("button", { name: /passkey/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Google|GitHub/ })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Setup code" })).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("standalone products do not opt into the Workshop hosted handoff", async () => {
  open("?stay", { hosted: true, passkeys: true }, "filament");
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  expect(screen.getByRole("link", { name: "Continue with Workshop" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Google|GitHub/ })).toBeNull();
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Remember this browser for 14 days" }).checked).toBe(
    false,
  );
});

test.each(["not an address", "http://localhost/"])(
  "%s does not redirect a visitor away from passkey sign-in",
  async (address) => {
    const { api } = open("", { address, passkeys: true, providers: [] });
    expect(await screen.findByRole("button", { name: "Sign in with a passkey" })).toBeInstanceOf(HTMLButtonElement);
    expect(api.navigations()).toEqual([]);
  },
);

test("a removed sign-in element cannot use late choices to send the browser to a provider", async () => {
  const pending = Promise.withResolvers<{ body: SignInChoices }>();
  const started = Promise.withResolvers<void>();
  const api = fakeApi({
    "GET /api/sign-in": () => {
      started.resolve();
      return pending.promise;
    },
  });
  const element = mountSignIn(document.body);
  await started.promise;
  element.remove();
  api.route("GET /api/sign-in", { body: { ...choices, passkeys: true, providers: [] } });
  document.body.append(element);
  pending.resolve({ body: choices });
  await screen.findByRole("button", { name: "Sign in with a passkey" });
  expect(screen.queryByRole("link", { name: "Continue with Workshop" })).toBeNull();
  expect(api.navigations()).toEqual([]);
});
