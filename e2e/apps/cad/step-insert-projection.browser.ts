import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("a sketch inserted from CAD history projects only edges of the earlier model", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  await extrudeRectangle(page, 2, "40", "30 mm");
  await expectSolidHeights(page, [12, 30]);
  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const order = steps.getByRole("button", { name: /^Step actions for / });
  const actions = steps.getByRole("button", { name: "Step actions for Extrude 1", exact: true });
  await expect(actions).toBeEnabled();
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: "View after this step", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Viewing after step 02", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Project edge", exact: true }).press("Enter");

  const project = page.getByRole("form", { name: "Project edges", exact: true });
  const edges = project.getByLabel("Model edge");
  await expect(edges).toBeFocused();
  await expect(edges.getByRole("option", { name: /Body 2/ })).toHaveCount(0);
  await edges.selectOption({ label: "Front top edge, Body 1" });
  await project.getByRole("button", { name: "Project edge", exact: true }).press("Enter");
  await expect(project.getByRole("list", { name: "Projected edges", exact: true })).toContainText(
    "Front top edge, Body 1",
  );
  await project.getByRole("button", { name: "Done", exact: true }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle", exact: true });
  await rectangle.getByLabel("Width", { exact: true }).fill("6");
  await rectangle.getByLabel("Height", { exact: true }).fill("4");
  await rectangle.getByRole("button", { name: "Finish sketch", exact: true }).press("Enter");
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Sketch 3");
  await ready(page);
  await expectSolidHeights(page, [12, 30]);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeEnabled();
  await undo.press("Enter");
  await expect(order).toHaveCount(4);
  await expect(order.nth(2)).toHaveAccessibleName("Step actions for Sketch 2");
});
