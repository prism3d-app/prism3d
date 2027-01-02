import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("insert a base-plane sketch from history, preserve the later solid, and undo once", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const order = steps.getByRole("button", { name: /^Step actions for / });
  await steps.getByRole("button", { name: "Step actions for Sketch 1", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "View after this step", exact: true }).press("Enter");
  const earlier = page.getByRole("region", { name: "Step history preview", exact: true });
  await expect(earlier.getByRole("heading", { name: "Viewing after step 01" })).toBeVisible();
  await expectSolidHeights(page, []);

  const sketch = page.getByRole("button", { name: "Sketch", exact: true });
  const start = page.getByRole("button", { name: "Start sketch", exact: true });
  await sketch.press("Enter");
  await expect(start).toBeVisible();
  await start.press("Escape");
  await expect(earlier).toBeVisible();

  await sketch.press("Enter");
  await start.press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle", exact: true });
  await rectangle.getByLabel("Width", { exact: true }).fill("12");
  await rectangle.getByLabel("Height", { exact: true }).fill("5");
  await rectangle.getByRole("button", { name: "Finish sketch", exact: true }).press("Enter");
  await expect(earlier).toHaveCount(0);
  await expect(order.nth(1)).toHaveAccessibleName("Step actions for Sketch 2");
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Extrude 1");
  await ready(page);
  await expectSolidHeights(page, [12]);

  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(order).toHaveCount(2);
  await expect(order.nth(1)).toHaveAccessibleName("Step actions for Extrude 1");
  await ready(page);
  await expectSolidHeights(page, [12]);
});
