import { verifyTwoSidedExtrusion } from "./cad-two-sided";
import { test } from "./owner-session";

test("installed Workspace previews both exact extrusion distances and undoes one step", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await verifyTwoSidedExtrusion(page);
});
