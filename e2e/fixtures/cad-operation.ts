import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { build } from "vite";
import { installedFixtures } from "../../apps/cad/web/src/operations/__tests__/fixture";
import type { InstalledProof } from "../../apps/cad/web/src/operations/__tests__/installed-driver";

const prefix = "/fixture/";
export const cadDriver = `${prefix}installed-cad.js`;

async function executable() {
  const bundle = await build({
    configFile: false,
    base: prefix,
    build: {
      write: false,
      lib: {
        entry: resolve(import.meta.dirname, "../../apps/cad/web/src/operations/__tests__/installed-driver.ts"),
        formats: ["es"],
        fileName: () => "installed-cad.js",
      },
      // Use the installed document's runtime. Bundling a second copy would also create a second session.
      rolldownOptions: { external: ["@prism3d/shared/runtime"] },
    },
    worker: { format: "es" },
  });
  const [built, extra] = Array.isArray(bundle) ? bundle : [bundle];
  if (!built || extra || !("output" in built)) throw new Error("Expected one in-memory CAD driver build");
  return new Map(
    built.output.map((file) => [
      `${prefix}${file.fileName}`,
      file.type === "chunk" ? file.code : typeof file.source === "string" ? file.source : Buffer.from(file.source),
    ]),
  );
}

export async function serveCadFixture(page: Page) {
  const { packages, publicKey, catalog, withdraw } = installedFixtures();
  const assets = await executable();
  const paths = {
    echo: `${prefix}${packages.echo.selection.sha256}.bin`,
    growth: `${prefix}${packages.growth.selection.sha256}.bin`,
    short: `${prefix}${packages.short.selection.sha256}.bin`,
    spin: `${prefix}${packages.spin.selection.sha256}.bin`,
  };
  for (const kind of ["echo", "growth", "short", "spin"] as const) assets.set(paths[kind], packages[kind].bytes);
  const reads: string[] = [];
  await page.route(
    (url) => url.pathname.startsWith(prefix),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = assets.get(path);
      if (body === undefined) return route.fulfill({ status: 404 });
      if (path.endsWith(".bin")) reads.push(path);
      return route.fulfill({
        body,
        contentType: path.endsWith(".js") ? "application/javascript" : "application/octet-stream",
      });
    },
  );
  const { echo, growth, short, spin } = packages;
  const proof: InstalledProof = {
    publicKey,
    catalog,
    packages: {
      echo: entry(echo),
      growth: entry(growth),
      short: entry(short),
      spin: entry(spin),
    },
  };
  return { proof, paths, reads, withdraw, pointDigest: echo.recipe.inputs[0]?.sha256 };
}

function entry({ selection, json, source }: InstalledProof["packages"]["echo"]) {
  return { selection, json, source };
}
