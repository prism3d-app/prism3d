import { expect, test } from "@playwright/test";
import { blankDesign, extrudeRectangle } from "../../cad-named-sizes";
import { userSession } from "../session";

test("rename a step from its row with the keyboard and keep its dependent solid", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await userSession(page);
  await blankDesign(page);
  await extrudeRectangle(page, 1, "0", "12 mm");
  const actions = (name: string) => page.getByRole("button", { name: `Step actions for ${name}`, exact: true });
  const dialog = page.getByRole("dialog", { name: "Rename step" });
  const name = dialog.getByLabel("Step name", { exact: true });
  const rename = async (step: string) => {
    await actions(step).press("Enter");
    const item = page.getByRole("menuitem", { name: "Rename…" });
    await expect(item).toBeFocused();
    await item.press("Enter");
    await expect(name).toBeFocused();
  };
  await rename("Sketch 1");
  await name.fill("");
  await name.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("Enter a step name");
  await name.fill("Discard me");
  await name.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(actions("Sketch 1")).toBeFocused();
  await rename("Sketch 1");
  await name.fill("Mount outline");
  await name.press("Enter");
  await expect(actions("Mount outline")).toBeFocused();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(actions("Sketch 1")).toBeVisible();
  await page.getByRole("button", { name: "Redo", exact: true }).press("Enter");
  await expect(actions("Mount outline")).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});
