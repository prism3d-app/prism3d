import { test } from "@playwright/test";
import { verifyCutEndFace, verifyEndFace, verifyEndFaceRepair } from "../../cad-end-face";
import { userSession } from "../session";

test("a named end face previews, reopens and undoes one exact extrusion", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await verifyEndFace(page);
});

test("a Cut can use a different body for its exact end and undo the pocket", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await verifyCutEndFace(page);
});

test("repair rejects an end face behind the sketch before accepting a valid replacement", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await verifyEndFaceRepair(page);
});
