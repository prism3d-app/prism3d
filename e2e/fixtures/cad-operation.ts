import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { installedFixtures } from "../../apps/cad/web/src/operations/__tests__/fixture";
import type { InstalledProof } from "../../apps/cad/web/src/operations/__tests__/installed-driver";
import { bundleCadFixture, cadFixturePrefix, serveCadFixtureAssets } from "./cad-fixture-assets";

const filename = "installed-cad.js";
export const cadDriver = `${cadFixturePrefix}${filename}`;

export async function serveCadFixture(page: Page) {
  const { packages, publicKey, catalog, withdraw } = installedFixtures();
  const assets = await bundleCadFixture(
    resolve(import.meta.dirname, "../../apps/cad/web/src/operations/__tests__/installed-driver.ts"),
    filename,
  );
  const paths = {
    echo: `${cadFixturePrefix}${packages.echo.selection.sha256}.bin`,
    growth: `${cadFixturePrefix}${packages.growth.selection.sha256}.bin`,
    short: `${cadFixturePrefix}${packages.short.selection.sha256}.bin`,
    spin: `${cadFixturePrefix}${packages.spin.selection.sha256}.bin`,
  };
  for (const kind of ["echo", "growth", "short", "spin"] as const) assets.set(paths[kind], packages[kind].bytes);
  const reads: string[] = [];
  await serveCadFixtureAssets(page, assets, (path) => reads.push(path));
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
