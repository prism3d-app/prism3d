import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startSlot(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page
    .getByRole("group", { name: "Draw tools" })
    .getByRole("button", { name: "Slot", exact: true })
    .press("Enter");
  return page.getByRole("form", { name: "Slot", exact: true });
}

test("a typed slot shows overall length and extrudes after its saved width is edited", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const slot = await startSlot(page);
  const spacing = slot.getByLabel("Center spacing");
  await expect(spacing).toBeFocused();
  await spacing.fill("0");
  await slot.getByLabel("Width").fill("8 mm");
  await slot.getByLabel("Angle", { exact: true }).fill("30");
  await slot.getByRole("button", { name: "Place slot" }).press("Enter");
  await expect(slot.getByRole("alert")).toBeVisible();
  await spacing.fill("20");
  await expect(slot.getByRole("status", { name: "Overall length" })).toHaveText("28 mm");
  await spacing.press("Enter");
  await slot.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(slot.getByLabel("Angle", { exact: true })).toHaveValue("30 deg");
  await slot.getByLabel("Width").fill("12 mm");
  await expect(slot.getByRole("status", { name: "Overall length" })).toHaveText("32 mm");
  await slot.getByRole("button", { name: "Finish sketch" }).press("Enter");

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Slot", exact: true }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("pick two slot centers and a side to place an exact closed sketch", async ({ page }) => {
  const slot = await startSlot(page);
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Missing slot canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await page.mouse.click(x + 16 * scale, y);
  await page.mouse.move(x + 8 * scale, y - 4 * scale);
  await expect(canvas.locator("path[data-preview]")).toHaveCount(2);
  await page.mouse.click(x + 8 * scale, y - 4 * scale);
  await expect(canvas.locator("path[data-segment]")).toHaveCount(2);
  await expect(canvas.locator("line[data-segment]")).toHaveCount(2);
  await expect.poll(async () => Number.parseFloat(await slot.getByLabel("Width").inputValue())).toBeCloseTo(8, 0);
  await slot.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
