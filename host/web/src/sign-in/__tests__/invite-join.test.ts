import { afterEach, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../shared/web/__tests__/fake-api";
import type { SignInChoices } from "../flow";
import { mountSignIn } from "../mount";
import { attestation, passkeyBrowser, registration, resetPasskeyBrowser } from "./passkey-browser";

afterEach(resetFakeApi);
afterEach(resetPasskeyBrowser);

const code = "ABCD-EFGH-JKMN";
const join = "/login/passkey/join";
const signedIn = { status: "signed_in", name: "Ada" };
const ready = { status: "ready" };
const provider = { id: "forge", name: "Forge" };
const signOut = { name: "Sign out and use the invite" };
const choices = { address: location.origin, setup: false, passkeys: true, providers: [] };

function open(reply: object = ready, options: Partial<SignInChoices> = {}) {
  history.replaceState(null, "", `/login/invite?next=/settings#${code}`);
  const api = fakeApi({
    "GET /api/sign-in": { body: { ...choices, ...options } },
    "POST /login/invite": { body: reply },
    [`POST ${join}/options`]: { body: registration },
    [`POST ${join}`]: { status: 204 },
  });
  const element = mountSignIn(document.body);
  return { api, element };
}

async function fillName() {
  const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "Your name" });
  input.value = "Grace";
  return input;
}

async function startPasskey() {
  await fillName();
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Join with a passkey" });
  button.click();
  return button;
}

test("signing out requires an explicit action and a fresh check before enabling join", async () => {
  const { api } = open(signedIn);
  const logout = await screen.findByRole("button", signOut);
  expect(screen.getByRole("heading", { name: "You’re signed in as Ada" }).tagName).toBe("H1");
  expect(screen.getByRole("link", { name: "Go to the workshop" }).getAttribute("href")).toBe("/");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", "/logout")).toEqual([]);
  const pending = Promise.withResolvers<{ status: number }>();
  let policy: RequestInit | undefined;
  api.route("POST /logout", (_, init) => {
    policy = init;
    return pending.promise;
  });
  api.route("POST /login/invite", { body: ready });
  logout.click();
  logout.click();
  await screen.findByRole("status");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", "/logout")).toMatchObject([{ body: undefined, query: "" }]);
  expect(policy).toMatchObject({ mode: "same-origin", credentials: "same-origin", cache: "no-store" });
  pending.resolve({ status: 200 });
  await screen.findByRole("heading", { name: "Join this workshop" });
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Your name" }).value).toBe("");
  expect(api.sent("POST", "/login/invite").map(({ body }) => body)).toEqual([{ code }, { code }]);
  expect(api.navigations()).toEqual([]);
});

test("a failed logout does not open the form or submit the invite again", async () => {
  const { api } = open(signedIn);
  api.route("POST /logout", { status: 403 });
  (await screen.findByRole("button", signOut)).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_check");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", "/login/invite")).toHaveLength(1);
});

test("the workshop must still match after logout before the invite can be sent again", async () => {
  const { api } = open(signedIn);
  const logout = await screen.findByRole("button", signOut);
  api.route("POST /logout", { status: 200 });
  api.route("GET /api/sign-in", { body: { ...choices, setup: true } });
  logout.click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_address");
  expect(api.sent("POST", "/login/invite")).toHaveLength(1);
});

test.each([`${join}/options`, join])("an account race at %s rechecks without signing anyone out", async (path) => {
  passkeyBrowser(async () => attestation);
  const { api } = open();
  api.route(`POST ${path}`, { status: 409, body: { error: "signed_in" } });
  await fillName();
  api.route("POST /login/invite", { body: signedIn });
  screen.getByRole("button", { name: "Join with a passkey" }).click();
  await screen.findByRole("button", signOut);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", "/logout")).toEqual([]);
  expect(api.navigations()).toEqual([]);
});

test("withdrawal during enrollment replaces the form with the current invite failure", async () => {
  passkeyBrowser(async () => attestation);
  const { api } = open();
  api.route(`POST ${join}`, { status: 409, body: { error: "code" } });
  await fillName();
  api.route("POST /login/invite", { status: 409, body: { code: "invite_unavailable" } });
  screen.getByRole("button", { name: "Join with a passkey" }).click();
  await waitFor(() => expect(screen.getByRole("alert").dataset["error"]).toBe("invite_unavailable"));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.navigations()).toEqual([]);
});

test("a cancelled passkey prompt leaves the invite usable for explicit retry", async () => {
  passkeyBrowser();
  const { api } = open();
  const retry = await startPasskey();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("cancelled");
  expect(api.sent("POST", `${join}/options`).map(({ body }) => body)).toEqual([{ code, name: "Grace" }]);
  expect(api.sent("POST", join)).toEqual([]);
  expect(retry.disabled).toBe(false);
  passkeyBrowser(async () => attestation);
  retry.click();
  await waitFor(() => expect(api.navigations()).toEqual([`${location.origin}/`]));
  expect(api.sent("POST", join)).toMatchObject([{ body: { credential: { id: "AQI" } } }]);
});

test("hosted enrollment sends the code only to the local start after selection", async () => {
  const { api } = open(ready, { hosted: true, providers: [provider] });
  api.route("POST /login/hosted/start", { status: 403 });
  await fillName();
  expect(api.sent("POST", "/login/hosted/start")).toEqual([]);
  const configured = screen.getByRole<HTMLButtonElement>("button", { name: "Join with Forge (workshop-configured)" });
  expect(configured.value).toBe("forge");
  screen.getByRole("button", { name: "Join with Google" }).click();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("hosted-refused");
  expect(api.sent("POST", "/login/hosted/start")).toMatchObject([
    {
      query: "",
      body: { provider: "google", next: "/", remember: false, enrollment: { purpose: "join", code, name: "Grace" } },
    },
  ]);
  expect(api.navigations()).toEqual([]);
});

test("even a lone configured provider needs an explicit POST with no secret in the DOM", async () => {
  const { api, element } = open(ready, { passkeys: false, providers: [provider] });
  const input = await fillName();
  const submitter = screen.getByRole<HTMLButtonElement>("button", { name: "Join with Forge" });
  const form = input.form;
  if (!form) throw new Error("Expected a native join form");
  expect([form.method, form.getAttribute("action")]).toEqual(["post", "/login/join"]);
  const submit = () => fireEvent(form, new SubmitEvent("submit", { submitter, bubbles: true, cancelable: true }));
  const formData = new FormData(form);
  formData.set(submitter.name, submitter.value);
  const collect = () => fireEvent(form, Object.assign(new Event("formdata"), { formData }));
  collect();
  expect(formData.has("code")).toBe(false);
  submitter.setAttribute("formmethod", "get");
  expect(submit()).toBe(false);
  submitter.removeAttribute("formmethod");
  expect(submit()).toBe(true);
  collect();
  expect(Object.fromEntries(formData)).toEqual({ provider: "forge", code, name: "Grace", next: "/" });
  expect(element.outerHTML.includes(code)).toBe(false);
  expect(api.navigations()).toEqual([]);
  formData.delete("code");
  collect();
  expect(formData.has("code")).toBe(false);
  expect(submit()).toBe(true);
  window.dispatchEvent(new Event("pagehide"));
  collect();
  expect(formData.has("code")).toBe(false);
  expect(input.value).toBe("");
});

test.each(["disconnect", "pagehide"] as const)("%s aborts a prompt and a restore never replays it", async (event) => {
  const pending = Promise.withResolvers<typeof attestation>();
  const started = Promise.withResolvers<AbortSignal | undefined>();
  passkeyBrowser(async (options) => {
    started.resolve(options.signal);
    return pending.promise;
  });
  const { api, element } = open();
  await startPasskey();
  const signal = await started.promise;
  if (event === "disconnect") {
    element.remove();
    document.body.append(element);
  } else {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  }
  expect(signal?.aborted).toBe(true);
  pending.resolve(attestation);
  await setImmediate();
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("invite_link");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.sent("POST", join)).toEqual([]);
  expect(api.sent("POST", "/login/invite")).toHaveLength(1);
  expect(api.navigations()).toEqual([]);
});
