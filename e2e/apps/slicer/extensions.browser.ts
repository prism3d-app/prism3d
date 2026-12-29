import { expect, test } from "@playwright/test";
import { bundle, registry, slicing } from "../../../shared/web/__tests__/extensions/fixtures";

test("a release package opens offline but a damaged cache and superseded approval do not", async ({
  page,
  context,
}) => {
  const { pin, manifest, bytes } = bundle();
  const { publicKey, signed } = registry();
  const catalog = signed([manifest]);
  const withdrawn = signed([], { sequence: 2, revoked: [{ id: pin.id, version: pin.version }] });
  const path = `/projects/assets/extensions/${pin.sha256}.bin`;
  await page.goto("/.isolated-ready");
  await context.addCookies([{ name: "fixture", value: "private", url: page.url() }]);
  await page.route(path, async (route) => {
    const cookie = await route.request().headerValue("cookie");
    await route.fulfill(cookie ? { status: 403 } : { body: Buffer.from(bytes) });
  });
  const store = await page.evaluateHandle(async () => {
    const path = "/slicer/extension-store.ts";
    const entry: typeof import("./extension-store") = await import(path);
    return entry.bundledExtensions;
  });
  const activate = (source: "release" | "cache", approval = catalog) =>
    page.evaluate(
      async ({ store, publicKey, approval, pin, slicing, source }) => {
        const result = await store(publicKey, approval)(pin, slicing, source);
        if (result.status === "blocked") return result.reason;
        return await result.data.get("description.json")?.text();
      },
      { store, publicKey, approval, pin, slicing, source },
    );
  expect(await activate("release")).toBe('{"kind":"slicing-engine"}');
  await context.setOffline(true);
  expect(await activate("cache")).toBe('{"kind":"slicing-engine"}');
  await page.evaluate(async (path) => {
    const cache = await caches.open("prism3d.extensions.v1");
    await cache.put(path, new Response("broken"));
  }, path);
  expect(await activate("cache")).toBe("integrity");
  expect(await activate("cache", withdrawn)).toBe("revoked");
  expect(await activate("cache")).toBe("stale");
});
