import { test } from "@playwright/test";
import { verifyNamedSizes } from "./cad-named-sizes";
import { signIn } from "./sign-in";

test("installed Workshop rebuilds and undoes named extrusion depths without an AI provider", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await verifyNamedSizes(page);
});
