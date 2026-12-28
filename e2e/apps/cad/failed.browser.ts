import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, changeInEditor } from "./in-editor";

const blocks: readonly Block[] = [
  { name: "Case", type: "block", size: "10 mm" },
  { name: "Lid", type: "block", size: "size" },
];

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`a step that cannot be made is named, and Undo repairs it, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await changeInEditor(page, blocks, "0 mm", true);
    const message = page.getByRole("status", { name: "Failed step" });
    await expect(message).toContainText("Lid failed.");
    await expect(message).toContainText("The last good model is shown.");
    await expect.poll(() => page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies.length)).toBe(2);
    await expect(page.getByRole("listitem").filter({ hasText: "Failed" })).toHaveText(/02\s+Lid\s+Failed/);
    await expect(page.getByText("Last good model", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).press("Enter");
    await expect(message).toHaveCount(0);
    await expect(page.getByText("2 bodies", { exact: true })).toBeVisible();
  });
}
