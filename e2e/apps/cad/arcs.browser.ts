import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startArc(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Center arc" }).press("Enter");
  return page.getByRole("form", { name: "Center arc", exact: true });
}

test("a typed arc can be reopened, edited, and closed with a straight edge for Extrude", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const card = await startArc(page);
  const start = page.getByRole("application", { name: "XY sketch canvas" });
  await expect(start).toBeFocused();
  await start.press("Enter");
  const radius = card.getByLabel("Radius");
  const sweep = card.getByLabel("Sweep");
  await radius.fill("10 mm");
  await sweep.fill("360 deg");
  await sweep.press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  await sweep.fill("180 deg");
  const sheet = page.getByRole("img", { name: "XY sketch canvas" });
  await expect(sheet.locator("path[data-preview]")).toBeVisible();
  await info.attach("Center arc preview", { body: await page.screenshot(), contentType: "image/png" });
  await sweep.press("Enter");
  await expect(sheet.locator("path[data-segment]")).toHaveCount(1);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  const step = page.getByRole("button", { name: "Sketch 1", exact: true });
  await step.press("Enter");
  await card.getByRole("button", { name: "Edit arc 1" }).press("Enter");
  await expect(radius).toHaveValue("10 mm");
  await expect(sweep).toHaveValue("180 deg");
  await radius.fill("12 mm");
  await card.getByRole("button", { name: "Update arc" }).press("Enter");
  await card.getByRole("button", { name: "Close with a line" }).press("Enter");
  await expect(sheet.locator("line[data-segment]")).toHaveCount(1);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Center arc" }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("three pointer picks place a center arc without closing its endpoints", async ({ page }) => {
  const card = await startArc(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing arc canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await page.mouse.click(x + 18 * scale, y);
  await page.mouse.move(x, y - 18 * scale);
  await expect(sheet.locator("path[data-preview]")).toBeVisible();
  await page.mouse.click(x, y - 18 * scale);
  await expect(sheet.locator("path[data-segment]")).toHaveCount(1);
  await expect(card.getByRole("status")).toHaveAttribute("data-outline", "open");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line", exact: true }).click();
  const line = page.getByRole("form", { name: "Line", exact: true });
  await line.getByLabel("Length").fill("10 mm");
  await line.getByLabel("Angle").fill("180");
  await line.getByRole("button", { name: "Place line" }).press("Enter");
  await expect(sheet.locator("[data-segment]")).toHaveCount(2);
  await line.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
