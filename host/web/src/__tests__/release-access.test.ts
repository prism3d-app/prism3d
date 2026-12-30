import { afterEach, expect, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../shared/web/__tests__/fake-api";
import { releaseFetch } from "../release/transport";
import { type FailureStatus, trackAccess } from "../release-access";
import { announceSignOut } from "../sign-out";

const user = { role: "user", profile: "ada", version: 0, printer_ids: null } as const;
const prefix = "/api/hassio_ingress/opaque";
const permissions = "/api/session/permissions";
const disposals: (() => void)[] = [];
const settle = () => new Promise<void>((done) => setImmediate(done));

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  delete document.documentElement.dataset["filamentHost"];
  delete document.documentElement.dataset["ingressPath"];
  resetFakeApi();
});

function ingress(path: string) {
  document.documentElement.dataset["filamentHost"] = "home-assistant";
  document.documentElement.dataset["ingressPath"] = prefix;
  window.history.replaceState(null, "", `${prefix}${path}`);
}

function guard() {
  const runtime = new BrowserRuntime({ installed: [] });
  const failed: FailureStatus[] = [];
  let refresh = () => {};
  const tracked = trackAccess(runtime, {
    show() {},
    checking() {},
    replaced() {},
    failed(status, retry) {
      failed.push(status);
      refresh = retry;
    },
  });
  disposals.push(tracked.dispose);
  return { runtime, failed, retry: () => refresh() };
}

test("Settings requires a verified profile and preserves the category without fragments", async () => {
  const next = "/settings?category=filament#clients";
  window.history.replaceState(null, "", next);
  const api = fakeApi({ [`GET ${permissions}`]: { status: 401 } });
  const { runtime, failed } = guard();
  await settle();
  expect(failed).toEqual([401]);
  expect(runtime.session).toBeNull();
  expect(api.navigations()).toEqual(["/login?next=%2Fsettings%3Fcategory%3Dfilament"]);
});

test("another tab's sign-out clears the visit before navigation and wins over a pending check", async () => {
  window.history.replaceState(null, "", "/settings#private");
  const path = `GET ${permissions}`;
  const api = fakeApi({ [path]: { body: user } });
  const { runtime } = guard();
  await settle();
  const visit = runtime.sessionSignal;
  expect(visit?.aborted).toBe(false);
  const pending = Promise.withResolvers<{ body: typeof user }>();
  api.route(path, () => pending.promise);
  window.dispatchEvent(new Event("focus"));
  const sender = new BroadcastChannel("prism3d:sign-out");
  try {
    sender.postMessage({ profile: "other" });
    sender.postMessage("signed-out");
    await waitFor(() => expect(api.navigations()).toEqual(["/login?next=%2Fsettings&stay=1"]));
    expect(visit?.aborted).toBe(true);
    pending.resolve({ body: user });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(runtime.session).toBeNull();
    expect(api.sent("GET", permissions)).toHaveLength(2);
  } finally {
    sender.close();
  }
});

test("only the Host's logout landing announces a fixed signal, never a bookmark or credential", () => {
  using post = spyOn(BroadcastChannel.prototype, "postMessage").mockImplementation(() => {});
  for (const address of ["/login", "/login?next=%2Fsettings&stay=1", "/login?error=session-ended"]) {
    history.replaceState(null, "", address);
    announceSignOut();
  }
  expect(post).not.toHaveBeenCalled();
  history.replaceState(null, "", "/login?stay=1");
  announceSignOut();
  expect(post.mock.calls).toEqual([["signed-out"]]);
});

test("without a message channel a focus check still detects sign-out", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  if (!descriptor) throw new Error("Missing browser channel fixture");
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: undefined });
  try {
    const path = `GET ${permissions}`;
    const api = fakeApi({ [path]: { body: user } });
    const { runtime } = guard();
    await settle();
    expect(runtime.session?.access).toEqual(user);
    api.route(path, { status: 401 });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(runtime.session).toBeNull();
    expect(api.navigations()).toEqual(["/login?next=%2F"]);
  } finally {
    Object.defineProperty(globalThis, "BroadcastChannel", descriptor);
  }
});

test("a persisted return without a hide cancels the previous visit even if access is denied", async () => {
  const path = `GET ${permissions}`;
  const api = fakeApi({ [path]: { body: user } });
  const { runtime, failed } = guard();
  await settle();
  const old = runtime.sessionSignal;
  api.route(path, { status: 401 });
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(old?.aborted).toBe(true);
  await settle();
  expect(failed).toEqual([401]);
  expect(api.navigations()).toEqual(["/login?next=%2F"]);
});

test.each(["GET", "POST", "DELETE"])(
  "a local Settings %s refusal rechecks the session without replay, then returns to the category if expired",
  async (method) => {
    const next = "/settings?category=filament#clients";
    const endpoint = "/api/filament/spoolman/addresses";
    window.history.replaceState(null, "", next);
    const permissionsRoute = `GET ${permissions}`;
    const api = fakeApi({ [permissionsRoute]: { body: user }, [`${method} ${endpoint}`]: { status: 401 } });
    const { runtime, failed } = guard();
    await settle();
    expect((await releaseFetch(endpoint, { method })).status).toBe(401);
    await settle();
    expect(runtime.session?.access).toEqual(user);
    expect(api.navigations()).toEqual([]);

    api.route(permissionsRoute, { status: 401 });
    expect((await releaseFetch(endpoint, { method })).status).toBe(401);
    await settle();
    expect(runtime.session).toBeNull();
    expect(failed).toEqual([401]);
    expect(api.navigations()).toEqual(["/login?next=%2Fsettings%3Fcategory%3Dfilament"]);
    expect(api.sent(method, endpoint)).toHaveLength(2);
  },
);

test("ingress retries the permissions check without a local sign-in and drops old reads on denial", async () => {
  ingress("/filament/spools/K7Q2M?from=label");
  const path = `GET ${prefix}${permissions}`;
  const api = fakeApi({ [path]: { status: 503 } });
  const { runtime, failed, retry } = guard();
  await settle();
  expect(failed).toEqual([503]);
  expect(runtime.session).toBeNull();
  api.route(path, { body: user });
  retry();
  await settle();
  expect(runtime.session?.access).toEqual(user);
  const refused = `${prefix}/api/filament/spools`;
  api.route(`GET ${refused}`, { status: 403, headers: { "X-Filament-Access": "denied" } });
  await releaseFetch(refused, {});
  expect(runtime.session).toBeNull();
  expect(failed).toEqual([503, 403]);
  expect(api.navigations()).toEqual([]);
});

test("a denied ingress request overtakes a pending recheck rather than reviving its profile", async () => {
  ingress("/settings");
  const path = `GET ${prefix}${permissions}`;
  const api = fakeApi({ [path]: { body: user } });
  const { runtime, failed } = guard();
  await settle();
  expect(runtime.session?.access).toEqual(user);
  const pending = Promise.withResolvers<{ body: typeof user }>();
  api.route(path, () => pending.promise);
  window.dispatchEvent(new Event("focus"));
  expect(api.sent("GET", `${prefix}${permissions}`)).toHaveLength(2);
  api.route(`GET ${prefix}/api/people`, { status: 401 });
  await releaseFetch(`${prefix}/api/people`, {});
  pending.resolve({ body: user });
  await settle();
  expect(runtime.session).toBeNull();
  expect(failed).toEqual([401]);
});

test("a verified ingress profile is a request precondition; ordinary errors are not access loss", async () => {
  ingress("/filament/spools");
  const shelf = `${prefix}/api/filament/spools`;
  const api = fakeApi({ [`GET ${shelf}`]: { status: 403 }, [`GET ${prefix}${permissions}`]: { body: user } });
  const { failed } = guard();
  await settle();
  expect((await releaseFetch(shelf, {})).status).toBe(403);
  expect(api.sent("GET", shelf)[0]?.headers.get("X-Filament-If-Profile")).toBe("ada");
  expect(failed).toEqual([]);
  api.route(`GET ${shelf}`, { status: 503, headers: { "X-Filament-Access": "denied" } });
  await releaseFetch(shelf, {});
  expect(failed).toEqual([503]);
});

test("a temporary local access outage resumes the same verified visit only after retry", async () => {
  const path = `GET ${permissions}`;
  const api = fakeApi({ [path]: { body: user } });
  const { failed, retry, runtime } = guard();
  await settle();
  const before = runtime.session;
  expect(before?.access).toEqual(user);
  api.route(path, { status: 503 });
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(failed).toEqual([503]);
  expect(runtime.session).toBe(before);
  api.route(path, { body: user });
  retry();
  await settle();
  expect(runtime.session).toBe(before);
  expect(api.navigations()).toEqual([]);
});

test.each([{ body: { ...user, profile: "grace" } }, { body: user, headers: { "X-Prism3D-Browser-Mode": "shared" } }])(
  "a verified profile or browser-mode change discards the old visit",
  async (replacement) => {
    const path = `GET ${permissions}`;
    const api = fakeApi({ [path]: { body: user, headers: { "X-Prism3D-Browser-Mode": "personal" } } });
    const { runtime } = guard();
    await settle();
    expect(runtime.session?.remembered).toBe(true);
    const reload = window.location.reload;
    let reloaded = false;
    window.location.reload = () => {
      reloaded = true;
    };
    try {
      api.route(path, replacement);
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(runtime.session).toBeNull();
      expect(reloaded).toBe(true);
    } finally {
      window.location.reload = reload;
    }
  },
);
