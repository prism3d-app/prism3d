import { test } from "@playwright/test";
import { verifyEndFace } from "./cad-end-face";
import { signIn } from "./sign-in";

test("installed Workshop previews and reopens a named CAD end face", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await verifyEndFace(page);
});
