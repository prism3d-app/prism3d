import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { bundleCadFixture, cadFixturePrefix, serveCadFixtureAssets } from "./cad-fixture-assets";

const filename = "installed-engine-controls.js";
let assets: ReturnType<typeof bundleCadFixture> | undefined;

export async function serveEngineControls(page: Page) {
  assets ??= bundleCadFixture(resolve(import.meta.dirname, "installed-engine-controls.ts"), filename, true);
  await serveCadFixtureAssets(page, await assets);
  return `${cadFixturePrefix}${filename}`;
}
