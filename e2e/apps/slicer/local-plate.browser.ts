import { expect, type Page, test } from "@playwright/test";
import { description } from "../../../apps/slicer/web/src/local/__tests__/metadata";
import { approve, fixture } from "../../../apps/slicer/web/src/local/__tests__/signed";

const vertices = [1, 2, 3, 4, 2, 3, 1, 8, 3];
const preferencePath = "/api/slicer/browser-engines";

async function prepare(page: Page, profile?: string) {
  const packages = [fixture(description, "one", 25), fixture(description, "two", 50)];
  const engines = packages.map(({ engine, pin }) => ({ engine, pin }));
  const loads: string[] = [];
  const unexpected: string[] = [];
  const allowed = new Set(profile ? [`GET ${preferencePath}`, `PUT ${preferencePath}`] : []);
  page.context().on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    const operation = `${request.method()} ${pathname}${search}`;
    if (allowed.has(operation)) return;
    if (request.method() !== "GET" || pathname.startsWith("/api/") || request.postDataBuffer() !== null) {
      unexpected.push(operation);
    }
  });
  await page.route("/fixture/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    const item = packages.find(({ pin }) => path === `/fixture/${pin.sha256}.bin`);
    if (!item) throw new Error(`Unexpected package ${path}`);
    loads.push(item.pin.distributionId);
    return route.fulfill({ body: Buffer.from(item.bytes) });
  });
  await page.goto("/.isolated-ready");
  const host = await page.evaluateHandle(
    async ({ engines, authority, profile }) => {
      const path = "/slicer/local-plate.ts";
      const { openPlate }: typeof import("./local-plate") = await import(path);
      return openPlate(engines, authority, profile);
    },
    { engines, authority: approve(packages), profile },
  );
  async function close() {
    await host.evaluate((plate) => plate.close());
    await expect.poll(() => page.workers().length).toBe(0);
    expect(unexpected).toEqual([]);
  }
  return { host, loads, close };
}

test("unavailable preferences cannot fall back to all signed engines", async ({ page }) => {
  await page.route(preferencePath, (route) => route.fulfill({ status: 503 }));
  const { host, loads, close } = await prepare(page, "ab123456-1234-4567-8901-123456789abc");
  await expect.poll(() => host.evaluate((plate) => plate.enabled())).toBe("unavailable");
  expect(await host.evaluate((plate) => plate.run("one"))).toEqual({
    progress: [],
    status: "refused",
    reason: "unavailable",
  });
  expect([loads, await host.evaluate((plate) => plate.profiles)]).toEqual([[], []]);
  await close();
});

test("a confirmed preference gates first use and disabling a cached engine blocks reuse", async ({ page }) => {
  const profile = "ab123456-1234-4567-8901-123456789abc";
  const initial = { profile_scope: profile, revision: "00000000-0000-0000-0000-000000000000", enabled: [] };
  const selected = { profile_scope: profile, revision: "abc12345-1234-4567-8901-123456789abc", enabled: ["two"] };
  const cleared = { ...initial, revision: "def12345-1234-4567-8901-123456789abc" };
  const writes: unknown[] = [];
  await page.route(preferencePath, (route) => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: [initial, selected, cleared][writes.length] });
  });
  const { host, loads, close } = await prepare(page, profile);
  const enabled = () => host.evaluate((plate) => plate.enabled());
  await expect.poll(enabled).toEqual([]);
  expect(await host.evaluate((plate) => plate.settings())).toEqual([
    {
      distributionId: "one",
      name: "Test",
      enabled: false,
      restriction: null,
      targets: [{ printer: "fixture", nozzleMicrons: 400 }],
    },
    {
      distributionId: "two",
      name: "Test",
      enabled: false,
      restriction: null,
      targets: [{ printer: "fixture", nozzleMicrons: 400 }],
    },
  ]);
  expect(await host.evaluate((plate) => plate.setEnabled("two", true))).toBe("saved");
  await expect.poll(enabled).toEqual(["two"]);
  expect(await host.evaluate((plate) => plate.run("one"))).toMatchObject({ reason: "disabled", action: "settings" });
  expect([loads, await host.evaluate((plate) => plate.profiles)]).toEqual([[], []]);
  expect(page.workers()).toHaveLength(1);
  expect(await host.evaluate((plate) => plate.run("two"))).toEqual({ distribution: "two", progress: [50], vertices });
  expect(await host.evaluate((plate) => plate.setEnabled("two", false))).toBe("saved");
  await expect.poll(enabled).toEqual([]);
  expect(await host.evaluate((plate) => plate.run("two", { source: "cache" }))).toMatchObject({ reason: "disabled" });
  expect(writes).toEqual([
    { ...initial, enabled: ["two"] },
    { ...selected, enabled: [] },
  ]);
  expect(loads).toEqual(["two"]);
  expect(await host.evaluate((plate) => plate.profiles)).toEqual(["two", "two"]);
  await close();
});

test("only an explicit eligible start resolves a host grant, and revocation clears the result", async ({ page }) => {
  const profile = "ab123456-1234-4567-8901-123456789abc";
  const selected = {
    profile_scope: profile,
    revision: "abc12345-1234-4567-8901-123456789abc",
    enabled: ["one", "two"],
  };
  await page.route(preferencePath, (route) => route.fulfill({ json: selected }));
  const { host, loads, close } = await prepare(page, profile);
  await expect.poll(() => host.evaluate((plate) => plate.enabled())).toEqual(["one", "two"]);
  expect(await host.evaluate((plate) => plate.settings())).toHaveLength(2);
  await host.evaluate((plate) => plate.policy("denied"));
  expect(await host.evaluate((plate) => plate.start("one"))).toMatchObject({ reason: "policy", action: "settings" });
  expect(await host.evaluate((plate) => [plate.resolutions, plate.profiles])).toEqual([[], []]);
  expect(loads).toEqual([]);
  expect(await host.evaluate((plate) => plate.start("two"))).toBe("two");
  expect(await host.evaluate((plate) => [plate.resolutions, plate.profiles])).toEqual([["two"], ["two", "two"]]);
  expect(loads).toEqual(["two"]);
  expect(await host.evaluate((plate) => plate.revoke())).toEqual({ status: "idle" });
  await close();
});

test("current host policy and metadata gate a cached choice without changing the preference", async ({ page }) => {
  const profile = "ab123456-1234-4567-8901-123456789abc";
  const selected = { profile_scope: profile, revision: "abc12345-1234-4567-8901-123456789abc", enabled: ["one"] };
  await page.route(preferencePath, (route) => route.fulfill({ json: selected }));
  const { host, loads, close } = await prepare(page, profile);
  await expect.poll(() => host.evaluate((plate) => plate.enabled())).toEqual(["one"]);
  expect(await host.evaluate((plate) => plate.run("one", { stop: "withdraw" }))).toMatchObject({
    progress: [],
    status: "refused",
    reason: "policy",
    action: "settings",
  });
  expect([loads, await host.evaluate((plate) => plate.profiles)]).toEqual([[], ["one"]]);
  await host.evaluate((plate) => plate.policy("allowed"));
  expect(await host.evaluate((plate) => plate.run("one"))).toMatchObject({ distribution: "one" });
  const cached = () => host.evaluate((plate) => plate.run("one", { source: "cache" }));
  await host.evaluate((plate) => plate.policy("denied"));
  expect(await host.evaluate((plate) => plate.settings()?.[0])).toMatchObject({
    enabled: true,
    restriction: "policy",
    targets: [],
  });
  expect(await cached()).toMatchObject({ reason: "policy", action: "settings" });
  await host.evaluate((plate) => plate.policy("unavailable"));
  expect(await host.evaluate((plate) => plate.settings())).toBeUndefined();
  expect(await cached()).toMatchObject({ reason: "unavailable" });
  expect(await host.evaluate((plate) => plate.profiles)).toEqual(["one", "one", "one"]);
  await host.evaluate((plate) => plate.policy("allowed"));
  expect(await cached()).toEqual({ distribution: "one", progress: [25], vertices });
  expect(loads).toEqual(["one"]);
  await close();
});

test("the browser loads only the selected package and its profiles, not the other enabled engine", async ({ page }) => {
  const { host, loads, close } = await prepare(page);
  const profiles = () => host.evaluate((plate) => plate.profiles);
  expect([loads, await profiles()]).toEqual([[], []]);
  expect(page.workers()).toHaveLength(1);
  expect(await host.evaluate((plate) => plate.run("two"))).toEqual({ distribution: "two", progress: [50], vertices });
  expect(loads).toEqual(["two"]);
  expect(await profiles()).toEqual(["two", "two"]);
  expect(await host.evaluate((plate) => plate.run("one"))).toEqual({ distribution: "one", progress: [25], vertices });
  expect(loads).toEqual(["two", "one"]);
  expect(await profiles()).toEqual(["two", "two", "one", "one"]);
  await close();
});

test("losing a cached package never fetches a replacement until an explicit release retry", async ({ page }) => {
  const { host, loads, close } = await prepare(page);
  const release = () => host.evaluate((plate) => plate.run("one"));
  const cached = () => host.evaluate((plate) => plate.run("one", { source: "cache" }));
  const expected = { distribution: "one", progress: [25], vertices };
  expect(await release()).toEqual(expected);
  expect(await cached()).toEqual(expected);
  expect(await page.evaluate(() => caches.delete("prism3d.extensions.v1"))).toBe(true);
  expect(await cached()).toMatchObject({ progress: [], reason: "engine", diagnostic: { code: "unavailable" } });
  expect(loads).toEqual(["one"]);
  expect(await release()).toEqual(expected);
  expect(loads).toEqual(["one", "one"]);
  await close();
});

for (const [stop, reason] of [
  ["cancel", "cancelled"],
  ["edit", "stale"],
  ["logout", "access-lost"],
] as const) {
  test(`${stop} on engine progress discards the local result and releases the worker`, async ({ page }) => {
    const { host, loads, close } = await prepare(page);
    const [model] = page.workers();
    expect(await host.evaluate((plate, stop) => plate.run("one", { stop }), stop)).toEqual({
      status: "refused",
      progress: [25],
      reason,
    });
    expect(loads).toEqual(["one"]);
    await expect.poll(() => page.workers().length).toBe(1);
    expect(page.workers()[0]).toBe(model);
    if (stop !== "logout") {
      expect(await host.evaluate((plate) => plate.run("one"))).toEqual({
        distribution: "one",
        progress: [25],
        vertices,
      });
    }
    await close();
  });
}
