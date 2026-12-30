import { expect, test } from "@playwright/test";
import { userSession } from "../session";

test("a picked rectangle corner previews, saves, reopens and can remove its tangent round", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("24");
  await rectangle.getByLabel("Height").fill("16");
  await rectangle.getByRole("button", { name: "Fit rectangle" }).click();
  await page.getByRole("button", { name: "Round corner", exact: true }).press("Enter");
  const round = page.getByRole("form", { name: "Round corner" });
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  await expect(round.getByLabel("Sketch corner")).toBeFocused();
  await canvas.locator('[data-round-corner="right"]').click();
  const radius = round.getByLabel("Radius");
  await expect(radius).toBeFocused();
  await radius.fill("25");
  await radius.press("Enter");
  await expect(round.getByRole("alert")).toBeVisible();
  await radius.fill("3");
  await expect(canvas.locator("path[data-preview]")).toHaveCount(1);
  await radius.press("Enter");
  await expect(canvas.locator('path[data-segment="round_1"]')).toHaveCount(1);
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");

  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Round corner", exact: true }).press("Enter");
  await round.getByLabel("Sketch corner").selectOption("right");
  await expect(radius).toHaveValue("3 mm");
  await round.getByRole("button", { name: "Remove round" }).press("Enter");
  await expect(canvas.locator("path[data-segment]")).toHaveCount(0);
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  // A rebuild disables Undo for a moment, and a key press on a disabled button is lost. A click waits for it.
  await expect(rectangle).toBeHidden();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(canvas.locator('path[data-segment="round_1"]')).toHaveCount(1);
});
