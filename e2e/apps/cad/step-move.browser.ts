import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("review a CAD move, refuse an unsafe position, move the step safely, and undo", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  await extrudeRectangle(page, 2, "50", "20 mm");
  await ready(page);

  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const order = steps.getByRole("button", { name: /^Step actions for / });
  const first = steps.getByRole("button", { name: "Step actions for Extrude 1", exact: true });
  await first.press("Enter");
  await page.getByRole("menuitem", { name: "Move…", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Move Extrude 1", exact: true });
  const position = dialog.getByRole("combobox", { name: "New position", exact: true });
  await expect(position).toBeFocused();
  await position.selectOption({ label: "At the beginning" });
  await expect(dialog.getByRole("list", { name: "Affected steps" })).toContainText("Extrude 1");
  await expect(dialog.getByRole("button", { name: "Move to beginning" })).toBeDisabled();

  await position.selectOption({ label: "After Sketch 2 (step 03)" });
  await expect(dialog.getByText("No steps would break.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Move after Sketch 2", exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(first).toBeFocused();
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Extrude 1");
  await ready(page);
  const notice = page.getByRole("status", { name: "Step moved", exact: true });
  await expect(notice).toContainText("Later steps rebuilt.");
  await expectSolidHeights(page, [12, 20]);

  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(order.nth(1)).toHaveAccessibleName("Step actions for Extrude 1");
  await ready(page);
  await expect(notice).toHaveCount(0);
  await expectSolidHeights(page, [12, 20]);
});
