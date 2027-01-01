import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { catalog, description } from "../../apps/slicer/web/src/local/__tests__/metadata";
import { approve, fixture } from "../../apps/slicer/web/src/local/__tests__/signed";
import { rewrite } from "../stand-in-app";
import { bundleCadFixture, cadFixturePrefix, serveCadFixtureAssets } from "./cad-fixture-assets";
import type { provider } from "./slicer-provider";

export const preference = "/api/slicer/browser-engines";
const runtime = "@prism3d/shared/runtime";
const slicer = "@prism3d/slicer/page";
const driver = "slicer-provider.js";
const runtimeWrapper = `${cadFixturePrefix}runtime.js`;
const pageWrapper = `${cadFixturePrefix}slicer-page.js`;

type Assets = Awaited<ReturnType<typeof bundleCadFixture>>;

// Keep the release's manifest, placement, session and runtime instance. Only the two
// constructor inputs differ; imports by URL still address the original packaged modules.
function decorate(html: string, assets: Assets, args: Parameters<typeof provider>) {
  return rewrite<{ imports: Record<string, string> }>(html, "imports", ({ imports }) => {
    if (!imports[runtime] || !imports[slicer]) throw new Error("Expected the installed runtime and Slicer page");
    const original = JSON.stringify(imports[runtime]);
    assets.set(
      runtimeWrapper,
      `
      export * from ${original};
      import { installRuntime as install } from ${original};
      import { provider } from "./${driver}";
      export const { catalogs, options, configure, requests } = await provider(...${JSON.stringify(args)});
      export function installRuntime(document, host) { return install(document, { ...host, ...options }); }
    `,
    );
    assets.set(
      pageWrapper,
      `
      import { element as SlicerPage } from ${JSON.stringify(imports[slicer])};
      import { catalogs } from "${runtime}";
      export class element extends SlicerPage { constructor() { super(catalogs); } }
    `,
    );
    return { imports: { ...imports, [runtime]: runtimeWrapper, [slicer]: pageWrapper } };
  });
}

// Vite may share metadata helpers between the provider and the lazy echo channel.
function engineRead(path: string, packages: ReadonlyMap<string, string>) {
  if (!path.startsWith(cadFixturePrefix)) return;
  if (path.endsWith(".js") && !/echo-channel|slice\.worker/.test(path)) return;
  const id = packages.get(path);
  return id ? `package:${id}` : path;
}

export async function installEngines(page: Page) {
  let preferred: "one" | "two" = "one";
  const packages = [fixture(description, "one", 25), fixture(description, "two", 50)];
  const engines = packages.map(({ pin, engine }) => ({ pin, engine, name: `Echo ${pin.distributionId}` }));
  const authority = approve(packages);
  const assets = await bundleCadFixture(resolve(import.meta.dirname, "slicer-provider.ts"), driver);
  const reads: string[] = [];
  const workers: string[] = [];
  const packagesByPath = new Map<string, string>();
  for (const { pin, bytes } of packages) {
    const path = `${cadFixturePrefix}${pin.sha256}.bin`;
    packagesByPath.set(path, pin.distributionId);
    assets.set(path, Buffer.from(bytes));
    assets.set(
      `${cadFixturePrefix}${pin.distributionId}.json`,
      JSON.stringify({ ...catalog, distributionId: pin.distributionId }),
    );
  }
  await serveCadFixtureAssets(page, assets);
  page.on("worker", (worker) => workers.push(new URL(worker.url()).pathname));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && !(request.method() === "PUT" && path === preference)) {
      throw new Error(`Unexpected write: ${request.method()} ${path}`);
    }
    if (request.isNavigationRequest()) {
      const response = await route.fetch({ maxRedirects: 0 });
      return route.fulfill({
        response,
        body: decorate(await response.text(), assets, [engines, authority, preferred]),
      });
    }
    const read = engineRead(path, packagesByPath);
    if (read) reads.push(read);
    return route.fallback();
  });
  return {
    reads,
    workers,
    preferOnNextLoad(id: "one" | "two") {
      preferred = id;
    },
    takeRequests: () =>
      page.evaluate(async (path) => {
        const host: Awaited<ReturnType<typeof provider>> = await import(path);
        return host.requests.splice(0);
      }, runtimeWrapper),
    configure: (setting: "allowed" | "approved" | "cached", value: boolean) =>
      page.evaluate(
        async ({ path, setting, value }) => {
          const host: Awaited<ReturnType<typeof provider>> = await import(path);
          host.configure("one", setting, value);
        },
        { path: runtimeWrapper, setting, value },
      ),
  };
}
