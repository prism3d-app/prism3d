import { expect } from "@playwright/test";
import { test } from "./owner-session";
import { releaseManifest } from "./release-document";
import { manageStandaloneStores } from "./stores-directory";

test("the Printers-only release manages Stores through Host without Filament", async ({ page }) => {
  await page.goto("/settings");
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual(["printers", "help", "settings"]);
  await manageStandaloneStores(page, "Printer Supplies", "Printer Supplies East");
});
