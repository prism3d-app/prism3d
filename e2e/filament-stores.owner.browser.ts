import { test } from "./owner-session";
import { manageStandaloneStores } from "./stores-directory";

test("the standalone Filament release manages Stores through Host without Printers", async ({ page }) => {
  await manageStandaloneStores(page, "Filament Supplies", "Filament Supplies West");
});
