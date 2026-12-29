import { expect, type Page, test } from "@playwright/test";
import { bundle, palette, pinFor, registry, slicing } from "../../../shared/web/__tests__/extensions/fixtures";
import { programs, serial } from "../../../shared/web/__tests__/extensions/modules";
import type { ExtensionPolicy } from "../../../shared/web/src/extensions/store";

async function prepare(page: Page, policy: ExtensionPolicy) {
  await page.goto("/.isolated-ready");
  const { publicKey, signed } = registry();
  const fixtures = {
    echo: bundle(policy, serial()),
    hang: bundle(policy, serial(programs.hang)),
    trap: bundle(policy, serial(programs.trap)),
    network: bundle(policy, serial(programs.echo, { operation: "fetch" })),
    growth: bundle(policy, serial(programs.grow)),
  };
  const entries = Object.entries(fixtures).map(([name, item]) => ({ ...item.manifest, version: name }));
  const catalog = signed(entries);
  const pins = entries.map(pinFor);
  for (const [i, item] of Object.values(fixtures).entries()) {
    await page.route(`/projects/assets/extensions/${pins[i]?.sha256}.bin`, (route) =>
      route.fulfill({ body: Buffer.from(item.bytes) }),
    );
  }
  return page.evaluateHandle(
    async ({ publicKey, catalog, pins, policy }) => {
      const path = "/slicer/extension-store.ts";
      const { bundledExtensions, BrowserRuntime }: typeof import("./extension-store") = await import(path);
      const runtime = new BrowserRuntime({ installed: [] });
      const store = bundledExtensions(publicKey, catalog);
      const model = new Uint8Array([41, 7, 12, 29]);
      const cancel = new AbortController();
      const access = new AbortController();
      runtime.setSession({ epoch: 1, access: { profile: "test", role: "admin", version: 1 } });
      return {
        async run(version: string, timeoutMs = 5000) {
          const pin = pins.find((item) => item.version === version);
          if (!pin) throw new Error("Unknown fixture");
          const result = await store.run(pin, policy, "release", {
            runtime,
            input: model.subarray(1, 3),
            timeoutMs,
            cancel: cancel.signal,
            access: access.signal,
          });
          return result.status === "complete" ? Array.from(new Uint8Array(result.output)) : result.status;
        },
        stop(reason: string) {
          if (reason === "logout") runtime.setSession(null);
          if (reason === "access") access.abort();
          if (reason === "cancel") cancel.abort();
          return Array.from(model);
        },
      };
    },
    { publicKey, catalog, pins, policy },
  );
}

for (const policy of [slicing, palette]) {
  test(`${policy.kind}: a real worker refuses imports, limits growth, stops hangs and recovers`, async ({ page }) => {
    const host = await prepare(page, policy);
    expect(await host.evaluate((host) => host.run("network"))).toBe("refused");
    expect(await host.evaluate((host) => host.run("growth"))).toBe("limit");
    expect(await host.evaluate((host) => host.run("trap"))).toBe("trap");
    expect(await host.evaluate((host) => host.run("hang", 500))).toBe("timeout");
    expect(await host.evaluate((host) => host.run("echo"))).toEqual([7, 12]);
    await expect.poll(() => page.workers().length).toBe(0);
  });
}

for (const reason of ["cancel", "logout", "access"]) {
  test(`${reason} ends only the running extension, not the model`, async ({ page }) => {
    const host = await prepare(page, slicing);
    const opened = page.waitForEvent("worker");
    const pending = host.evaluate((host) => host.run("hang"));
    const worker = await opened;
    const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
    expect(await host.evaluate((host, reason) => host.stop(reason), reason)).toEqual([41, 7, 12, 29]);
    expect(await pending).toBe(reason === "cancel" ? "cancelled" : "access-lost");
    await closed;
  });
}
