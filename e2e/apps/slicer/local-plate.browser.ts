import { expect, type Page, test } from "@playwright/test";
import { description } from "../../../apps/slicer/web/src/local/__tests__/metadata";
import { approve, fixture } from "../../../apps/slicer/web/src/local/__tests__/signed";

const vertices = [1, 2, 3, 4, 2, 3, 1, 8, 3];

async function prepare(page: Page) {
  const packages = [fixture(description, "one", 25), fixture(description, "two", 50)];
  const engines = packages.map(({ engine, pin }) => ({ engine, pin }));
  const loads: string[] = [];
  const unexpected: string[] = [];
  page.context().on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    if (request.method() !== "GET" || pathname.startsWith("/api/") || request.postDataBuffer() !== null) {
      unexpected.push(`${request.method()} ${pathname}${search}`);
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
    async ({ engines, authority }) => {
      const path = "/slicer/local-plate.ts";
      const { openPlate }: typeof import("./local-plate") = await import(path);
      return openPlate(engines, authority);
    },
    { engines, authority: approve(packages) },
  );
  async function close() {
    await host.evaluate((plate) => plate.close());
    await expect.poll(() => page.workers().length).toBe(0);
    expect(unexpected).toEqual([]);
  }
  return { host, loads, close };
}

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
