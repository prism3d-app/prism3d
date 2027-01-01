import { verifyEndFace } from "./cad-end-face";
import { test } from "./owner-session";

test("installed Workspace previews and reopens a named CAD end face", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await verifyEndFace(page);
});
