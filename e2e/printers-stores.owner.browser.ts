import { test } from "./owner-session";
import { manageStandaloneStores } from "./stores-directory";

test("the Printers-only release manages Stores through Host without Filament", async ({ page }) => {
  await manageStandaloneStores(page, "Printer Supplies", "Printer Supplies East");
});
