import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startCurve(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Bézier curve" }).press("Enter");
  return page.getByRole("form", { name: "Bézier curve", exact: true });
}

const arch = [
  ["First handle X", "0"],
  ["First handle Y", "10"],
  ["Second handle X", "10"],
  ["Second handle Y", "10"],
  ["End X", "10"],
  ["End Y", "0"],
] as const;

test("a typed curve refuses a loop, reopens with its handles, and closes with a line for Extrude", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const card = await startCurve(page);
  const start = page.getByRole("application", { name: "XY sketch canvas" });
  await expect(start).toBeFocused();
  await start.press("Enter");
  await expect(card.getByLabel("First handle X")).toBeFocused();
  for (const [name, value] of arch) await card.getByLabel(name).fill(value);
  await card.getByLabel("First handle X").fill("15");
  await card.getByLabel("Second handle X").fill("-5");
  const sheet = page.getByRole("img", { name: "XY sketch canvas" });
  await expect(sheet.locator("path[data-preview]")).toBeVisible();
  await expect(sheet.locator("[data-handle]")).toHaveCount(2);
  await card.getByLabel("End Y").press("Enter");
  await expect(sheet.locator("path[data-segment]")).toHaveCount(1);
  await card.getByRole("button", { name: "Close with a line" }).press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(sheet.locator("[data-segment]")).toHaveCount(1);

  const edit = card.getByRole("button", { name: "Edit curve 1" });
  await edit.press("Enter");
  await expect(card.getByLabel("First handle X")).toHaveValue("15 mm");
  await card.getByLabel("First handle X").fill("0");
  await card.getByLabel("Second handle X").fill("10 mm");
  await info.attach("Bézier curve handles", { body: await page.screenshot(), contentType: "image/png" });
  await card.getByRole("button", { name: "Update curve" }).press("Enter");
  await card.getByRole("button", { name: "Close with a line" }).press("Enter");
  await expect(sheet.locator("line[data-segment]")).toHaveCount(1);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByText("0 bodies", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await edit.press("Enter");
  await expect(card.getByLabel("Second handle X")).toHaveValue("10 mm");
  await expect(card.getByLabel("Start X")).toHaveValue("0 mm");
  await card.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^Sketch 1/ }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("four pointer picks place a curve that a line can continue", async ({ page }) => {
  const card = await startCurve(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing curve canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await page.mouse.click(x, y - 20 * scale);
  await expect(card.getByLabel("First handle Y")).toHaveValue(/^2\d(\.\d+)? mm$/);
  await page.mouse.click(x + 20 * scale, y - 20 * scale);
  await page.mouse.move(x + 20 * scale, y);
  await expect(sheet.locator("path[data-preview]")).toBeVisible();
  await expect(sheet.locator("[data-handle]")).toHaveCount(2);
  await page.mouse.click(x + 20 * scale, y);
  await expect(sheet.locator("path[data-segment]")).toHaveCount(1);
  await expect(card.getByRole("status")).toHaveAttribute("data-outline", "open");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line", exact: true }).click();
  const line = page.getByRole("form", { name: "Line", exact: true });
  await line.getByLabel("Length").fill("10 mm");
  await line.getByLabel("Angle").fill("-90");
  await line.getByRole("button", { name: "Place line" }).press("Enter");
  await expect(sheet.locator("[data-segment]")).toHaveCount(2);
  await line.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
