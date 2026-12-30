import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startPolygon(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page
    .getByRole("group", { name: "Draw tools" })
    .getByRole("button", { name: "Polygon", exact: true })
    .press("Enter");
  return page.getByRole("form", { name: "Polygon", exact: true });
}

test("an exact polygon refuses a fractional side count, reopens, and can extrude", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const card = await startPolygon(page);
  const sides = card.getByLabel("Sides");
  const radius = card.getByLabel("Corner radius");
  await expect(sides).toBeFocused();
  await sides.fill("4.5");
  await radius.fill("12 mm");
  await card.getByLabel("Angle").fill("45");
  await radius.press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  await sides.fill("4");
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  await expect(canvas.locator("line[data-preview]")).toHaveCount(4);
  await sides.press("Enter");
  await expect(canvas.locator("line[data-segment]")).toHaveCount(4);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByText("0 bodies", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(card.getByLabel("Angle")).toHaveValue("45 deg");
  await expect(radius).toHaveValue("12 mm");
  await radius.fill("15 mm");
  await radius.press("Enter");
  await expect(card).toHaveCount(0);

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Polygon", exact: true }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("picking a center and a corner preserves the chosen side count", async ({ page }) => {
  const card = await startPolygon(page);
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Missing polygon canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await card.getByLabel("Sides").fill("5");
  await page.mouse.move(x, y - 12 * scale);
  await expect(canvas.locator("line[data-preview]")).toHaveCount(5);
  await page.mouse.click(x, y - 12 * scale);
  await expect(canvas.locator("line[data-segment]")).toHaveCount(5);
  await expect.poll(async () => Number.parseFloat(await card.getByLabel("Angle").inputValue())).toBeCloseTo(90, 0);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
