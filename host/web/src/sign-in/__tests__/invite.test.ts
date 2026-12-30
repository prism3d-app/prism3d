import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import { trustedWorkshop } from "../invite";
import { mountSignIn } from "../mount";

afterEach(resetFakeApi);

const code = "ABCD-EFGH-JKMN";
const choices = { address: location.origin, passkeys: true, providers: [], setup: false };

test.each([
  ["http://localhost:8080", true],
  ["http://127.0.0.1:8080", true],
  ["http://127.0.0.2:8080", false],
  ["http://[::1]:8080", true],
  ["https://workshop.example:8080", true],
  ["https://Workshop.Example:443", true],
  ["https://workshop.example/", true],
  ["https://user@workshop.example", false],
  ["https://workshop.example/path", false],
  ["https://workshop.example/../", false],
  ["https://workshop.example?other", false],
  ["https://workshop.example#other", false],
  ["http://localhost.example", false],
  ["http://127.0.0.1.example", false],
  ["http://192.168.0.1", false],
  ["http://workshop.example", false],
  ["ftp://localhost", false],
] as const)("a matching origin still needs HTTPS or loopback: %s", (address, allowed) => {
  expect(trustedWorkshop(address, new URL(address))).toBe(allowed);
});

test("the invite secret leaves history synchronously and only reaches a same-origin check before joining", async () => {
  history.replaceState(null, "", `/login/invite#${code}`);
  const policy: (RequestInit | undefined)[] = [];
  const api = fakeApi({
    "GET /api/sign-in": (_, init) => {
      policy.push(init);
      return { body: choices };
    },
    "POST /login/invite": (_, init) => {
      policy.push(init);
      return { body: { status: "ready" } };
    },
  });
  const page = mountSignIn(document.body);
  expect(location.href).toBe(`${location.origin}/login/invite`);
  expect(history.state).toBeNull();
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Your name" });
  expect(name.required).toBe(true);
  expect(name.maxLength).toBe(60);
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(page.outerHTML.includes(code)).toBe(false);
  expect(new FormData(name.form ?? undefined).has("code")).toBe(false);
  expect(JSON.stringify([localStorage, sessionStorage]).includes(code)).toBe(false);
  expect(api.sent("POST", "/login/invite")).toMatchObject([{ body: { code }, query: "" }]);
  expect(policy).toHaveLength(2);
  for (const init of policy)
    expect(init).toMatchObject({
      cache: "no-store",
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
    });
  expect(api.sent("POST", "/login/passkey/join/options")).toEqual([]);
  expect(api.navigations()).toEqual([]);
});

test.each([
  { address: undefined },
  { address: "http://localhost:8080" },
  { address: "https://workshop.example" },
  { address: "http://workshop.example@localhost" },
  { address: "http://localhost:bad" },
  { address: "invalid" },
  { setup: true },
  { passkeys: false },
])("an unverified or unconfigured workshop cannot receive an invite: %j", async (overrides) => {
  history.replaceState(null, "", `/login/invite#${code}`);
  const api = fakeApi({ "GET /api/sign-in": { body: { ...choices, ...overrides } } });
  mountSignIn(document.body);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_address");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", "/login/invite")).toEqual([]);
  expect(api.navigations()).toEqual([]);
});

test.each(["", "#ABCD-EFGH-JKML", "#ABCD-EFGH-JK0N", "#ABCD-EFGH-JKMI", "#ABCD-EFGH-JKMO", `#${code}&next=/`])(
  "no code check or provider redirect for an incomplete or malformed link %s",
  async (fragment) => {
    history.replaceState(null, "", `/login/invite${fragment}`);
    const api = fakeApi({
      "GET /api/sign-in": { body: { ...choices, passkeys: false, providers: [{ id: "one", name: "One" }] } },
    });
    mountSignIn(document.body);
    expect(location.hash).toBe("");
    expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_link");
    expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe("/login?stay");
    expect(api.sent("POST", "/login/invite")).toEqual([]);
    expect(api.navigations()).toEqual([]);
  },
);

test.each(["/login", "/login/invite/"])("a fragment at %s never supplies a manual invite code", async (path) => {
  history.replaceState(null, "", `${path}#${code}`);
  const api = fakeApi({ "GET /api/sign-in": { body: choices } });
  mountSignIn(document.body);
  (await screen.findByText("Have an invite code?")).click();
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Invite code" }).value).toBe("");
  expect(location.hash).toBe("");
  expect(api.sent("POST", "/login/invite")).toEqual([]);
});

test("a lost choices response requires a fresh link, including when reopened in the same tab", async () => {
  history.replaceState(null, "", `/login/invite#${code}`);
  const api = fakeApi({ "GET /api/sign-in": { status: 503 } });
  mountSignIn(document.body);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_check");
  expect(api.sent("POST", "/login/invite")).toEqual([]);
  api.route("GET /api/sign-in", { body: choices });
  api.route("POST /login/invite", { body: { status: "ready" } });
  history.replaceState(null, "", "/login/invite#PQRS-TUVW-2345");
  window.dispatchEvent(new Event("hashchange"));
  expect(location.hash).toBe("");
  await screen.findByRole("button", { name: "Join with a passkey" });
  expect(api.sent("POST", "/login/invite").map(({ body }) => body)).toEqual([{ code: "PQRS-TUVW-2345" }]);
});

test("a provider race returns to sign-in without replaying the invite or starting the only provider", async () => {
  history.replaceState(null, "", "/login?error=signed_in");
  const api = fakeApi({
    "GET /api/sign-in": { body: { ...choices, providers: [{ id: "one", name: "One" }], passkeys: false } },
  });
  mountSignIn(document.body);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("signed_in");
  expect(api.sent("POST", "/login/invite")).toEqual([]);
  expect(api.sent("POST", "/logout")).toEqual([]);
  expect(api.navigations()).toEqual([]);
});

test.each([
  [409, { code: "invite_expired" }, "invite_expired"],
  [409, { code: "invite_unavailable" }, "invite_unavailable"],
  [403, {}, "invite_address"],
  [503, { status: "ready" }, "invite_check"],
  [409, { code: "unknown" }, "invite_check"],
  [200, { status: "signed_in", name: 123 }, "invite_check"],
  [200, { status: "unexpected" }, "invite_check"],
] as const)("an unusable invite stops before any join action: %i %j", async (status, body, error) => {
  history.replaceState(null, "", `/login/invite#${code}`);
  const api = fakeApi({ "GET /api/sign-in": { body: choices }, "POST /login/invite": { status, body } });
  mountSignIn(document.body);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(error);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe("/login?stay");
  expect(api.navigations()).toEqual([]);
});
