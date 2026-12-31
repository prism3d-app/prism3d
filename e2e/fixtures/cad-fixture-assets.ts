import type { Page } from "@playwright/test";
import { build, type InlineConfig } from "vite";
import { withCadKernel } from "../../shared/web/cad.config";

export const cadFixturePrefix = "/fixture/";
type Assets = Map<string, string | Buffer>;

export async function bundleCadFixture(entry: string, filename: string, kernel = false): Promise<Assets> {
  const config: InlineConfig = {
    configFile: false,
    base: cadFixturePrefix,
    build: {
      write: false,
      lib: { entry, formats: ["es"], fileName: () => filename },
      // Share the installed document's runtime and session, not a bundled copy.
      rolldownOptions: { external: ["@prism3d/shared/runtime"] },
    },
    worker: { format: "es" },
  };
  const bundle = await build(kernel ? withCadKernel(config) : config);
  const [built, extra] = Array.isArray(bundle) ? bundle : [bundle];
  if (!built || extra || !("output" in built)) throw new Error("Expected one in-memory CAD fixture build");
  return new Map(
    built.output.map((file) => [
      `${cadFixturePrefix}${file.fileName}`,
      file.type === "chunk" ? file.code : typeof file.source === "string" ? file.source : Buffer.from(file.source),
    ]),
  );
}

export async function serveCadFixtureAssets(page: Page, assets: Assets, readPackage?: (path: string) => void) {
  await page.route(
    (url) => url.pathname.startsWith(cadFixturePrefix),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = assets.get(path);
      if (body === undefined) return route.fulfill({ status: 404 });
      if (path.endsWith(".bin")) readPackage?.(path);
      const kind = path.endsWith(".js") ? "javascript" : path.endsWith(".wasm") ? "wasm" : "octet-stream";
      return route.fulfill({ body, contentType: `application/${kind}` });
    },
  );
}
