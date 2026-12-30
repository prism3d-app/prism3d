import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import { userSession } from "../session";

async function startLine(page: Page) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "XY", exact: true }).press("Space");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line" }).press("Enter");
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  return {
    card: page.getByRole("form", { name: "Line", exact: true }),
    start: page.getByRole("application", { name: "XY sketch canvas" }),
    preview: canvas.locator("line[data-preview]"),
    segment: canvas.locator('[data-segment="line_1"]'),
  };
}

async function endpoints(line: Locator) {
  return line.evaluate((element) => {
    const coordinate = (name: string) => Number.parseFloat(element.getAttribute(name) ?? "");
    return { x1: coordinate("x1"), y1: coordinate("y1"), x2: coordinate("x2"), y2: coordinate("y2") };
  });
}

async function finishAndReopen(page: Page, card: Locator) {
  await card.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(card).toBeHidden();
  const step = page.getByRole("button", { name: "Sketch 1", exact: true });
  await expect(step).toBeEnabled();
  await step.press("Enter");
  await expect(card).toBeVisible();
}

async function keyboardHorizontal({ page }: { page: Page }, info: TestInfo) {
  const { card, start, preview, segment } = await startLine(page);
  await expect(start).toBeFocused();
  await start.press("ArrowRight");
  await start.press("ArrowUp");
  await start.press("Enter");
  const length = card.getByLabel("Length");
  const angle = card.getByLabel("Angle");
  await expect(length).toBeFocused();
  await length.pressSequentially("18 mm");
  const horizontal = { x1: 1, y1: -1, x2: 19, y2: -1 };
  expect(await endpoints(preview)).toEqual(horizontal);

  const suggest = page.getByRole("switch", { name: "Suggest constraints" });
  const accept = card.getByRole("button", { name: "Accept Horizontal and place" });
  await expect(suggest).toBeChecked();
  await expect(accept).toBeVisible();
  await info.attach("Horizontal suggestion", { body: await page.screenshot(), contentType: "image/png" });
  await suggest.press("Space");
  await expect(suggest).not.toBeChecked();
  await expect(suggest).toBeFocused();
  await expect(accept).toBeHidden();
  await expect(length).toHaveValue("18 mm");
  await expect(angle).toHaveValue("");
  await suggest.press("Space");
  await expect(suggest).toBeChecked();
  await expect(accept).toBeVisible();
  await expect(length).toHaveValue("18 mm");
  await expect(angle).toHaveValue("");
  await expect(segment).toHaveCount(0);
  await accept.press("Enter");
  await expect(preview).toHaveCount(0);
  expect(await endpoints(segment)).toEqual(horizontal);

  await finishAndReopen(page, card);
  const remove = card.getByRole("button", { name: "Remove Horizontal from line 1" });
  await expect(remove).toBeVisible();
  expect(await endpoints(segment)).toEqual(horizontal);
  await remove.press("Enter");
  await expect(remove).toBeHidden();
  await finishAndReopen(page, card);
  expect(await endpoints(segment)).toEqual(horizontal);
  await expect(remove).toBeHidden();

  await length.press("Escape");
  await expect(card).toBeHidden();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(remove).toBeVisible();
  expect(await endpoints(segment)).toEqual(horizontal);
}

async function nearVertical(page: Page) {
  const { card, start, preview, segment } = await startLine(page);
  const box = await start.boundingBox();
  if (!box) throw new Error("Missing sketch canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const x = Math.round(box.x + box.width / 2 - 10 * scale);
  const y = Math.round(box.y + box.height / 2 + 12 * scale);
  await page.mouse.click(x, y);
  // One mm across and 30 up is about 2° off vertical. Use the same pixels for hover and click.
  const end = { x: x + Math.round(scale), y: y - Math.round(30 * scale) };
  await page.mouse.move(end.x, end.y);
  const free = await endpoints(preview);
  expect(free.x1).toBeCloseTo(-10, 0);
  expect(free.y1).toBeCloseTo(12, 0);
  expect(free.x2).toBeCloseTo(-9, 0);
  expect(free.y2).toBeCloseTo(-18, 0);
  await expect(segment).toHaveCount(0);
  const accept = card.getByRole("button", { name: "Accept Vertical and place" });
  const remove = card.getByRole("button", { name: "Remove Vertical from line 1" });
  await expect(accept).toBeVisible();
  return { card, preview, segment, accept, remove, free, end };
}

for (const viewport of [
  { width: 1024, height: 720 },
  { width: 1360, height: 960 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("toggling suggestions keeps the typed length and undo restores a removed Horizontal", keyboardHorizontal);

    test("leaving the canvas preserves the preview until Vertical is accepted", async ({ page }, info) => {
      const { card, preview, segment, accept, remove, free } = await nearVertical(page);
      await accept.hover();
      await info.attach("Vertical suggestion", { body: await page.screenshot(), contentType: "image/png" });
      expect(await endpoints(preview)).toEqual(free);
      await accept.click();
      await expect(preview).toHaveCount(0);
      const placed = await endpoints(segment);
      expect(placed.x1).toBe(free.x1);
      expect(placed.y1).toBe(free.y1);
      expect(placed.x2).toBe(placed.x1);
      expect(placed.y2).toBeCloseTo(-18, 0);
      await finishAndReopen(page, card);
      await expect(remove).toBeVisible();
      expect(await endpoints(segment)).toEqual(placed);
    });

    test("clicking the suggested endpoint places the free line without a constraint", async ({ page }) => {
      const { card, segment, remove, free, end } = await nearVertical(page);
      await page.mouse.click(end.x, end.y);
      expect(await endpoints(segment)).toEqual(free);
      await finishAndReopen(page, card);
      expect(await endpoints(segment)).toEqual(free);
      await expect(remove).toHaveCount(0);
    });

    test("Shift-click accepts the axis at the pointer without travelling back to the card", async ({ page }) => {
      const { segment, remove, free, end } = await nearVertical(page);
      await page.keyboard.down("Shift");
      await page.mouse.click(end.x, end.y);
      await page.keyboard.up("Shift");
      const placed = await endpoints(segment);
      expect(placed.x2).toBe(free.x1);
      expect(placed.y2).toBeCloseTo(-18, 0);
      await expect(remove).toBeVisible();
    });
  });
}
