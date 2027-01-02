import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("select a flat face in CAD history and insert a sketch on that earlier solid", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  await extrudeRectangle(page, 2, "40", "30 mm");
  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const order = steps.getByRole("button", { name: /^Step actions for / });
  await steps.getByRole("button", { name: "Step actions for Extrude 1", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "View after this step", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Viewing after step 02", exact: true })).toBeVisible();
  await expectSolidHeights(page, [12]);

  const heading = page.getByRole("heading", { name: "Bodies", exact: true });
  await steps.locator("summary").filter({ has: heading }).press("Enter");
  await steps.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
  const top = steps.getByRole("button", { name: "Top face", exact: true });
  await expect(top).toBeEnabled();
  await top.press("Enter");
  await expect(page.getByRole("status", { name: "History selection", exact: true })).toHaveText("Top face, Body 1");

  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  const confirm = page.getByRole("region", { name: "Sketch on selected face", exact: true });
  await confirm.getByRole("button", { name: "Use this face", exact: true }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle", exact: true });
  await expect(rectangle.getByLabel("Corner U", { exact: true })).toBeVisible();
  await rectangle.getByLabel("Width", { exact: true }).fill("6");
  await rectangle.getByLabel("Height", { exact: true }).fill("4");
  await rectangle.getByRole("button", { name: "Finish sketch", exact: true }).press("Enter");
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Sketch 3");
  await expect(order.nth(3)).toHaveAccessibleName("Step actions for Sketch 2");
  await ready(page);
  await expectSolidHeights(page, [12, 30]);
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(order).toHaveCount(4);
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Sketch 2");
});
