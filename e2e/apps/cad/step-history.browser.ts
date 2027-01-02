import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("view an earlier step and return to the latest drawing without editing history", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  await extrudeRectangle(page, 2, "50", "20 mm");
  await ready(page);
  await expectSolidHeights(page, [12, 20]);

  const trigger = page.getByRole("button", { name: "Step actions for Extrude 1", exact: true });
  await trigger.press("Enter");
  await page.getByRole("menuitem", { name: "View after this step", exact: true }).press("Enter");
  const preview = page.getByRole("region", { name: "Step history preview", exact: true });
  await expect(preview.getByRole("heading", { name: "Viewing after step 02" })).toBeVisible();
  await expectSolidHeights(page, [12]);
  await expect(page.getByText("Later", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await expect(preview.getByRole("button", { name: "Return to latest" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expectSolidHeights(page, [12, 20]);
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expectSolidHeights(page, [12]);
});
