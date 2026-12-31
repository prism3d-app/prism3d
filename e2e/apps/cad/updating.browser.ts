import { expect, test } from "@playwright/test";
import { type Block, changeInEditor } from "./in-editor";

/** The first is quick, and only the others change with the size. */
const blocks = Array.from({ length: 8 }, (_, at): Block => {
  const name = `Block ${at + 1}`;
  return at ? { name, type: "slow", size: "size" } : { name, type: "block", size: "10 mm" };
});

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`the keyboard stops a slow rebuild, updates it later and undoes a change, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await changeInEditor(page, blocks, "30 mm", false);
    const update = page.getByLabel("Update", { exact: true });
    const manage = page.getByRole("button", { name: "Manage sizes", exact: true });
    await expect(update).toContainText(/Updating, step [2-8] of 8/);
    await manage.press("Enter");
    await expect(page.getByText("size · 30 mm", { exact: true })).toBeVisible();
    // The page answers while the engine is busy.
    await page.keyboard.press("Shift+H");
    await expect(page.getByRole("complementary", { name: "Steps" })).toHaveCount(0);
    await update.getByRole("button", { name: "Stop" }).press("Enter");
    await expect(update).toContainText("Out of date");
    const again = update.getByRole("button", { name: "Update" });
    await expect(again).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(update).toContainText(/Updating, step [2-8] of 8/);
    await update.getByRole("button", { name: "Undo" }).press("Enter");
    await page.keyboard.press("Shift+H");
    await manage.press("Enter");
    await expect(page.getByText("size · 20 mm", { exact: true })).toBeVisible();
    await expect(update).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText("8 bodies", { exact: true })).toBeVisible();
  });
}
