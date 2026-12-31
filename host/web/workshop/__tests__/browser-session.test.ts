import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { screen, within } from "@testing-library/dom";
import { placePublished } from "../../src/release/document";
import { openRelease } from "../../src/release/shell";
import { fakeApi } from "./fake-api";

const permissions = "/api/session/permissions";
const browser = "/api/session/browser";
const extend = `${browser}/extend`;
const bookmark = "/settings?category=filament";
const serverStart = Date.UTC(2026, 0, 1);
const browserStart = Date.UTC(2030, 0, 1); // A wrong local calendar doesn't move the Host's deadline.
const minute = 60_000;
let close: (() => void) | undefined;
let clock: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  close?.();
  close = undefined;
  clock?.mockRestore();
  clock = undefined;
  jest.useRealTimers();
});

function windowEnding(idle: number, absolute = 8 * 60 * minute) {
  return {
    headers: { Date: new Date(serverStart + (Date.now() - browserStart)).toUTCString() },
    body: {
      mode: "shared",
      idle_deadline: new Date(serverStart + idle).toISOString(),
      absolute_deadline: new Date(serverStart + absolute).toISOString(),
    },
  };
}

async function open() {
  await placePublished("settings", "settings-page");
  jest.useFakeTimers();
  jest.setSystemTime(browserStart);
  clock = spyOn(performance, "now").mockImplementation(() => Date.now() - browserStart);
  history.replaceState(null, "", bookmark);
  const root = document.createElement("div");
  document.body.append(root);
  close = await openRelease(root, "prism3d");
  await setImmediate();
  return root;
}

function access() {
  return { body: { role: "admin", profile: "ada", version: 0 } };
}

async function advance(ms: number) {
  jest.advanceTimersByTime(ms);
  await setImmediate();
}

test("the shell warns at two minutes and only an explicit action extends idle time", async () => {
  const reply = Promise.withResolvers<ReturnType<typeof windowEnding>>();
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(3 * minute),
    [`POST ${extend}`]: () => reply.promise,
  });
  const root = await open();
  const page = root.querySelector("settings-page");
  expect(page).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  await advance(minute);
  expect(screen.getByText(/signs out in 2 minutes/)).toBeTruthy();
  expect(api.sent("POST", extend)).toHaveLength(0);
  const stay = screen.getByRole<HTMLButtonElement>("button", { name: "Stay signed in" });
  stay.click();
  expect(stay.disabled).toBe(true);
  expect(api.sent("POST", extend)[0]?.headers.get("X-Prism3D-Session-Action")).toBe("stay-signed-in");
  stay.click();
  expect(api.sent("POST", extend)).toHaveLength(1);
  reply.resolve(windowEnding(16 * minute));
  await setImmediate();
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  expect(root.querySelector("settings-page")).toBe(page);
  expect(api.navigations()).toEqual([]);
});

test("Sign out now keeps the visit until the Host confirms, then leaves a sign-in link", async () => {
  const reply = Promise.withResolvers<{ status: number }>();
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(minute),
    "POST /logout": () => reply.promise,
  });
  const root = await open();
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Sign out now" });
  button.click();
  button.click();
  expect(button.disabled).toBe(true);
  expect(api.sent("POST", "/logout")).toHaveLength(1);
  expect(api.sent("POST", "/logout")[0]?.headers.get("Accept")).toBe("application/json");
  expect(root.querySelector("settings-page")).not.toBeNull();
  reply.resolve({ status: 204 });
  await setImmediate();
  expect(root.querySelector("settings-page")).toBeNull();
  expect(api.navigations()).toEqual(["/login?stay=1"]);
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
    "/login?next=%2Fsettings%3Fcategory%3Dfilament&stay=1",
  );
});

test("a refused sign-out keeps the private visit and lets the person retry", async () => {
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(minute),
    "POST /logout": { status: 503 },
  });
  const root = await open();
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Sign out now" });
  const form = button.form;
  if (!form) throw new Error("Missing sign-out form");
  button.click();
  await setImmediate();
  expect(within(form).getByRole("alert").hasAttribute("data-sign-out-error")).toBe(true);
  expect(button.disabled).toBe(false);
  expect(root.querySelector("settings-page")).not.toBeNull();
  expect(api.navigations()).toEqual([]);

  api.route("POST /logout", { status: 204 });
  button.click();
  await setImmediate();
  expect(root.querySelector("settings-page")).toBeNull();
  expect(api.navigations()).toEqual(["/login?stay=1"]);
});

test("the eight-hour warning cannot renew and dismissing it doesn't prevent sign-out", async () => {
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => (Date.now() === browserStart ? windowEnding(minute, minute) : { status: 401 }),
  });
  const root = await open();
  expect(screen.getByRole("heading", { name: "This session is ending" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  const signOut = screen.getByRole<HTMLButtonElement>("button", { name: "Sign out now" });
  expect(signOut.form?.getAttribute("action")).toBe("/logout");
  expect(signOut.form?.method).toBe("post");
  screen.getByRole("button", { name: "OK" }).click();
  expect(screen.queryByRole("heading", { name: "This session is ending" })).toBeNull();
  await advance(minute);
  expect(api.navigations()).toEqual(["/login?next=%2Fsettings%3Fcategory%3Dfilament&error=session-ended"]);
  expect(api.sent("POST", extend)).toHaveLength(0);
  expect(root.querySelector("settings-page")).toBeNull();
});

test.each([503, "network"] as const)("failed renewal (%s) leaves the deadline and permits retry", async (failure) => {
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(minute),
    [`POST ${extend}`]: () => {
      if (failure === "network") throw new TypeError("Network unavailable");
      return { status: failure };
    },
  });
  await open();
  screen.getByRole("button", { name: "Stay signed in" }).click();
  await setImmediate();
  expect(screen.getByText("Could not extend your session. Try again before it ends.")).toBeTruthy();
  expect(screen.getByText(/signs out in 1 minute\./)).toBeTruthy();
  expect(api.navigations()).toEqual([]);
  api.route(`POST ${extend}`, () => windowEnding(15 * minute));
  screen.getByRole("button", { name: "Stay signed in" }).click();
  await setImmediate();
  expect(screen.queryByRole("heading", { name: "Still there?" })).toBeNull();
  expect(api.sent("POST", extend)).toHaveLength(2);
});

test("a personal browser never warns; a later shared timing read uses the current browser", async () => {
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: { body: { mode: "personal" } },
  });
  await open();
  await advance(2 * minute);
  expect(api.sent("GET", browser)).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  api.route(`GET ${browser}`, () => windowEnding(3 * minute));
  window.dispatchEvent(new Event("focus"));
  await setImmediate();
  expect(screen.getByRole("button", { name: "Stay signed in" })).toBeTruthy();
});

test("a deadline check accepts renewal from another tab without starting another renewal", async () => {
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(Date.now() === browserStart ? minute : 15 * minute),
  });
  const root = await open();
  const page = root.querySelector("settings-page");
  expect(screen.getByRole("button", { name: "Stay signed in" })).toBeTruthy();
  await advance(minute);
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  expect(root.querySelector("settings-page")).toBe(page);
  expect(api.navigations()).toEqual([]);
  expect(api.sent("POST", extend)).toHaveLength(0);
});

test("sign-out cancels an in-flight renewal and ignores its late answer", async () => {
  const reply = Promise.withResolvers<ReturnType<typeof windowEnding>>();
  let pending: AbortSignal | null | undefined;
  const api = fakeApi({
    [`GET ${permissions}`]: access(),
    [`GET ${browser}`]: () => windowEnding(minute),
    "POST /logout": { status: 204 },
    [`POST ${extend}`]: (_sent, init) => {
      pending = init?.signal;
      return reply.promise;
    },
  });
  const root = await open();
  screen.getByRole("button", { name: "Stay signed in" }).click();
  screen.getByRole("button", { name: "Sign out now" }).click();
  await setImmediate();
  expect(pending?.aborted).toBe(true);
  reply.resolve(windowEnding(15 * minute));
  await setImmediate();
  expect(root.querySelector("settings-page")).toBeNull();
  expect(screen.queryByRole("button", { name: "Stay signed in" })).toBeNull();
  expect(api.sent("POST", extend)).toHaveLength(1);
});
