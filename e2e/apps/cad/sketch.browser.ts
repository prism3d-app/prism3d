import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

async function blank(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
}

test("a keyboard-only rectangle can be corrected, edited, undone and restored from its draft", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await blank(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  const plane = page.getByRole("form", { name: "Choose a sketch plane" });
  await expect(plane.getByRole("button", { name: "XY" })).toBeFocused();
  await plane.getByRole("button", { name: "XZ" }).press("Space");
  await expect(plane.getByRole("button", { name: "XZ" })).toHaveAttribute("aria-pressed", "true");
  await plane.getByRole("button", { name: "Start sketch" }).press("Enter");
  const card = page.getByRole("form", { name: "Rectangle" });
  await expect(card.getByLabel("Width")).toBeFocused();
  await card.getByLabel("Width").fill("0");
  await card.getByLabel("Height").fill("28");
  await card.getByLabel("Height").press("Enter");
  await expect(card.getByRole("alert")).toBeVisible();
  await card.getByLabel("Width").fill("48");
  await card.getByLabel("Width").press("Enter");
  const steps = page.getByRole("complementary", { name: "Steps" });
  await steps.getByRole("button", { name: "Sketch 1" }).press("Enter");
  await expect(page.getByRole("img", { name: "XZ sketch canvas" })).toBeVisible();
  await expect(card.getByLabel("Corner Z")).toHaveValue("0 mm");
  await expect(card.getByLabel("Width")).toHaveValue("48 mm");
  await card.getByLabel("Width").fill("52 mm");
  await card.getByLabel("Width").press("Enter");
  await expect(steps.getByRole("button", { name: "Sketch 1" })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await steps.getByRole("button", { name: "Sketch 1" }).press("Enter");
  await expect(card.getByLabel("Width")).toHaveValue("48 mm");
  await card.getByLabel("Width").press("Escape");
  await expect(card).toHaveCount(0);
  await expect(page.getByText("0 bodies")).toBeVisible();
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(page.getByRole("button", { name: "Open Untitled design" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Open Untitled design" }).press("Enter");
  await steps.getByRole("button", { name: "Sketch 1" }).press("Enter");
  await expect(card.getByLabel("Width")).toHaveValue("48 mm");
});

test("two canvas clicks preview and place a rectangle without making a body", async ({ page }) => {
  await blank(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).click();
  await page.getByRole("button", { name: "Start sketch" }).click();
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Missing sketch canvas");
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const scale = Math.min(box.width / 120, box.height / 100);
  await page.mouse.click(middle.x, middle.y);
  await page.mouse.move(middle.x + scale * 24, middle.y - scale * 16);
  const outline = canvas.locator(".cad-editor-sketch-outline");
  await expect(outline).toHaveAttribute("data-preview", "");
  await page.mouse.click(middle.x + scale * 24, middle.y - scale * 16);
  await expect(outline).not.toHaveAttribute("data-preview", "");
  await expect.poll(async () => Number.parseFloat(await page.getByLabel("Width").inputValue())).toBeCloseTo(24, 0);
  await expect.poll(async () => Number.parseFloat(await page.getByLabel("Height").inputValue())).toBeCloseTo(16, 0);
  await page.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1" })).toBeVisible();
  await expect(page.getByText("0 bodies")).toBeVisible();
});

test("Steps can hide a visible XZ sketch by pointer and show it by keyboard without a history edit", async ({
  page,
}) => {
  await blank(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).click();
  await page.getByRole("button", { name: "XZ", exact: true }).click();
  await page.getByRole("button", { name: "Start sketch" }).click();
  await page.getByLabel("Width").fill("48 mm");
  await page.getByLabel("Height").fill("28 mm");
  await page.getByRole("button", { name: "Finish sketch" }).click();
  const model = page.locator("viewport-view");
  const points = () =>
    model.evaluate((view: ViewportView) =>
      Array.from(view.bodies.find(({ geometry }) => geometry.lines)?.geometry.points ?? []),
    );
  const xz = [0, 0, 0, 48, 0, 0, 48, 0, 0, 48, 0, 28, 48, 0, 28, 0, 0, 28, 0, 0, 28, 0, 0, 0];
  await expect.poll(points).toEqual(xz);
  const steps = page.getByRole("complementary", { name: "Steps" });
  const eye = steps.getByRole("button", { name: /^(Hide|Show) Sketch 1$/ });
  await eye.click();
  await expect(eye).toHaveAccessibleName("Show Sketch 1");
  await expect.poll(points).toEqual([]);
  await eye.press("Space");
  await expect(eye).toBeFocused();
  await expect(eye).toHaveAccessibleName("Hide Sketch 1");
  await expect.poll(points).toEqual(xz);
  await eye.press("Enter");
  await expect.poll(points).toEqual([]);

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Sketch 1 · Rectangle" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(steps.getByRole("button", { name: "Sketch 1", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Redo", exact: true }).press("Enter");
  await expect(eye).toHaveAccessibleName("Show Sketch 1");
  await expect.poll(points).toEqual([]);
});

test("a circle can be sized by pointer and reopened with an exact diameter on its plane", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await blank(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "YZ", exact: true }).press("Space");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Circle" }).press("Enter");
  const card = page.getByRole("form", { name: "Circle" });
  await expect(card.getByLabel("Diameter")).toBeFocused();
  const view = page.getByRole("img", { name: "YZ sketch canvas" });
  const box = await view.boundingBox();
  if (!box) throw new Error("Missing sketch canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12 * scale, y, { steps: 4 });
  const outline = view.locator("circle.cad-editor-sketch-outline");
  await expect(outline).toHaveAttribute("data-preview", "");
  await page.mouse.up();
  await expect(outline).not.toHaveAttribute("data-preview", "");
  await expect.poll(async () => Number.parseFloat(await card.getByLabel("Diameter").inputValue())).toBeCloseTo(24, 0);
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");

  const step = page.getByRole("button", { name: "Sketch 1", exact: true });
  await step.press("Enter");
  const center = await card.getByLabel("Center Y").inputValue();
  await card.getByLabel("Diameter").fill("32 mm");
  await expect(outline).toHaveAttribute("r", "16");
  await info.attach("Circle sketch, small desktop", { body: await page.screenshot(), contentType: "image/png" });
  await card.getByLabel("Diameter").press("Enter");
  await expect(page.getByText("0 bodies")).toBeVisible();
  await step.press("Enter");
  await expect(card.getByLabel("Diameter")).toHaveValue("32 mm");
  await expect(card.getByLabel("Center Y")).toHaveValue(center);
});
