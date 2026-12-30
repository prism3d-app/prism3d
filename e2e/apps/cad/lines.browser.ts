import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

async function startLine(page: Page, plane = "XY") {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: plane, exact: true }).press("Space");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line" }).press("Enter");
  return page.getByRole("form", { name: "Line", exact: true });
}

test("a keyboard line chain reopens from its saved draft and can explicitly close and extrude", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const card = await startLine(page, "YZ");
  const start = page.getByRole("application", { name: "YZ sketch canvas" });
  const canvas = page.getByRole("img", { name: "YZ sketch canvas" });
  await expect(start).toBeFocused();
  await start.press("ArrowRight");
  await start.press("Enter");
  const length = card.getByLabel("Length");
  const angle = card.getByLabel("Angle");
  await expect(length).toBeFocused();
  await length.fill("0");
  await length.press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  await length.fill("18");
  await length.press("Tab");
  await expect(angle).toBeFocused();
  await angle.fill("0");
  await angle.press("Enter");
  await length.fill("13 mm");
  await angle.fill("90");
  await angle.press("Enter");
  await expect(canvas.locator("[data-segment]")).toHaveCount(2);
  await expect(canvas.locator('[data-segment="line_1"]')).toHaveAttribute("x1", "1");
  await expect(canvas.locator('[data-segment="line_1"]')).toHaveAttribute("x2", "19");
  await expect(canvas.locator('[data-segment="line_2"]')).toHaveAttribute("y2", "-13");
  await length.fill("5");
  await expect(canvas.locator("[data-preview]")).toHaveCount(1);
  await length.press("Escape");
  await expect(canvas.locator("[data-preview]")).toHaveCount(0);
  await expect(canvas.locator("[data-segment]")).toHaveCount(2);

  await info.attach("Open line sketch, small desktop", { body: await page.screenshot(), contentType: "image/png" });
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  const step = page
    .getByRole("complementary", { name: "Steps" })
    .getByRole("button", { name: "Sketch 1", exact: true });
  await expect(step).toBeVisible();
  await page.getByRole("button", { name: "Open…" }).click();
  const resume = page.getByRole("button", { name: "Open Untitled design" });
  await expect(resume).toBeVisible();
  await page.reload();
  await resume.press("Enter");
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  const openProfile = page.getByRole("region", { name: "Choose an extrusion profile" });
  await expect(openProfile.getByRole("alert")).toBeVisible();
  await openProfile.getByRole("button", { name: "Edit sketch" }).press("Enter");
  await expect(canvas.locator("[data-segment]")).toHaveCount(2);
  await expect(card.getByRole("status")).toHaveAttribute("data-outline", "open");
  await card.getByRole("button", { name: "Close with a line" }).press("Enter");
  await expect(canvas.locator('[data-segment="line_3"]')).toHaveAttribute("x2", "1");
  await expect(canvas.locator('[data-segment="line_3"]')).toHaveAttribute("y2", "0");
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(step).toBeVisible();
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await openProfile.getByRole("button", { name: "Sketch 1 · Line" }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("pointer line picks stay free until the marked start is explicitly picked", async ({ page }) => {
  const card = await startLine(page);
  const sheet = page.locator(".cad-editor-sketch-sheet");
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing sketch canvas");
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const scale = Math.min(box.width / 120, box.height / 100);
  const pick = (x: number, y: number) => page.mouse.click(center.x + x * scale, center.y - y * scale);
  await pick(0, 0);
  await page.mouse.move(center.x + 20 * scale, center.y + 4 * scale);
  await expect(sheet.locator("line[data-preview]")).toHaveCount(1);
  await pick(20, -4);
  await pick(18, 20);
  await pick(3, 20);
  await pick(4, 3);
  await expect(sheet.locator("[data-segment]")).toHaveCount(4);
  await expect(card.getByRole("status")).toHaveAttribute("data-outline", "open");
  await sheet.locator(".cad-editor-line-start").click();
  await expect(sheet.locator("[data-segment]")).toHaveCount(5);
  await expect(card.getByRole("status")).toHaveCount(0);
  await card.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
