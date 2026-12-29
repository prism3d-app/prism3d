import { expect } from "@playwright/test";
import { test } from "./owner-session";
import { releaseManifest } from "./release-document";
import { manageStandaloneStores } from "./stores-directory";

test("the standalone Filament release manages Stores through Host without Printers", async ({ page }) => {
  await page.goto("/settings");
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual(["filament", "help", "settings"]);
  await manageStandaloneStores(page, "Filament Supplies", "Filament Supplies West");
});
