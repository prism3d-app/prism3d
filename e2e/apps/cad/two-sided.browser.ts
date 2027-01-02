import { test } from "@playwright/test";
import { verifyRefusedSideDistance, verifyTwoSidedCutTarget, verifyTwoSidedExtrusion } from "../../cad-two-sided";
import { userSession } from "../session";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
});

test("each exact distance previews on its own side and one Undo removes the committed extrusion", async ({ page }) => {
  await verifyTwoSidedExtrusion(page);
});

test("a two-sided Cut keeps its chosen body when edited back to one side", async ({ page }) => {
  await verifyTwoSidedCutTarget(page);
});

test("a zero Side 2 distance is refused without changing the saved body and can be corrected", async ({ page }) => {
  await verifyRefusedSideDistance(page);
});
