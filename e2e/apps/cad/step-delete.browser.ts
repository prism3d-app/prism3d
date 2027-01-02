import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("review and delete one CAD step, then undo from the notice", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const trigger = steps.getByRole("button", { name: "Step actions for Sketch 1", exact: true });
  const dialog = page.getByRole("dialog", { name: "Delete Sketch 1?", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const later = steps.getByRole("button", { name: "Step actions for Extrude 1", exact: true });
  const openDelete = async () => {
    await trigger.press("Enter");
    await page.keyboard.press("ArrowUp");
    await expect(page.getByRole("menuitem", { name: "Delete…", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(cancel).toBeFocused();
    await expect(dialog.getByRole("list", { name: "Affected steps" })).toContainText("02 Extrude 1");
  };
  await openDelete();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expectSolidHeights(page, [12]);

  await openDelete();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Delete step", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  await expect(later).toBeVisible();
  await ready(page);
  await expect(page.getByRole("status", { name: "Failed step", exact: true })).toContainText("Extrude 1 failed.");
  await expectSolidHeights(page, [12]);

  const undo = page.getByRole("button", { name: "Undo delete", exact: true });
  await expect(undo).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(undo).toHaveCount(0);
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("status", { name: "Failed step", exact: true })).toHaveCount(0);
  await expectSolidHeights(page, [12]);
});
