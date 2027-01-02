import { expect, test } from "@playwright/test";
import { blankDesign, expectSolidHeights, extrudeRectangle, ready } from "../../cad-named-sizes";
import { userSession } from "../session";

test("review affected steps, turn a sketch off and back on, and undo using the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  const action = page.getByRole("button", { name: "Step actions for Sketch 1", exact: true });
  const dialog = page.getByRole("dialog", { name: "Turn off Sketch 1?", exact: true });
  const confirm = dialog.getByRole("button", { name: "Turn off step", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const openTurnOff = async () => {
    await action.press("Enter");
    const rename = page.getByRole("menuitem", { name: "Rename…", exact: true });
    await expect(rename).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Turn off…", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(cancel).toBeFocused();
    await expect(dialog.getByRole("list", { name: "Affected steps" })).toContainText("Extrude 1");
  };
  await openTurnOff();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(action).toBeFocused();
  await expectSolidHeights(page, [12]);

  await openTurnOff();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await ready(page);
  await expect(page.getByText("Turned off", { exact: true })).toBeVisible();
  const failure = page.getByRole("status", { name: "Failed step", exact: true });
  await expect(failure).toContainText("Extrude 1 failed.");
  await expectSolidHeights(page, [12]);

  await action.press("Enter");
  await page.getByRole("menuitem", { name: "Turn back on", exact: true }).press("Enter");
  await expect(failure).toHaveCount(0);
  await expect(page.getByText("Turned off", { exact: true })).toHaveCount(0);
  await ready(page);
  await expectSolidHeights(page, [12]);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeEnabled();
  await undo.press("Enter");
  await expect(failure).toBeVisible();
  await expect(undo).toBeEnabled();
  await undo.press("Enter");
  await expect(failure).toHaveCount(0);
  await expectSolidHeights(page, [12]);
});
