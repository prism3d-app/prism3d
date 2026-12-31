import { verifyNamedSizes } from "./cad-named-sizes";
import { test } from "./owner-session";

test("installed Workspace rebuilds and undoes named extrusion depths without an AI provider", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await verifyNamedSizes(page);
});
