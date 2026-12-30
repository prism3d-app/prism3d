import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import { userSession } from "../session";

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
});

async function finishAndReopen(page: Page, drawing: Locator) {
  await drawing.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(drawing).toBeHidden();
  const step = page.getByRole("button", { name: "Sketch 1", exact: true });
  await expect(step).toBeEnabled();
  await step.press("Enter");
  await expect(drawing).toBeVisible();
}

async function undoAndReopen(page: Page) {
  await page.getByRole("button", { name: "Cancel sketch" }).click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(page.getByRole("form", { name: "Line", exact: true })).toBeVisible();
}

async function drawChain(page: Page, count: 2 | 3) {
  await page.getByRole("group", { name: "Draw tools" }).getByRole("button", { name: "Line" }).press("Enter");
  const sheet = page.getByRole("application", { name: "XY sketch canvas" });
  const box = await sheet.boundingBox();
  if (!box) throw new Error("Missing sketch canvas");
  const scale = Math.min(box.width / 120, box.height / 100);
  const pick = (x: number, y: number) =>
    page.mouse.click(box.x + box.width / 2 + x * scale, box.y + box.height / 2 - y * scale);
  // Plain pointer picks leave both the lengths and the directions free.
  await pick(-25, -14);
  await pick(-3, -8);
  await pick(3, 6);
  if (count === 3) await pick(21, -2);
  const canvas = page.getByRole("img", { name: "XY sketch canvas" });
  await expect(canvas.locator("line[data-segment]")).toHaveCount(count);
  return {
    drawing: page.getByRole("form", { name: "Line", exact: true }),
    first: canvas.locator('[data-segment="line_1"]'),
    second: canvas.locator('[data-segment="line_2"]'),
    third: canvas.locator('[data-segment="line_3"]'),
  };
}

async function vector(line: Locator) {
  return line.evaluate((element) => {
    const coordinate = (name: string) => Number.parseFloat(element.getAttribute(name) ?? "");
    const x = coordinate("x2") - coordinate("x1");
    const y = coordinate("y2") - coordinate("y1");
    return { x, y, length: Math.hypot(x, y) };
  });
}

async function angleBetween(first: Locator, second: Locator) {
  const [a, b] = await Promise.all([vector(first), vector(second)]);
  expect(a.length).toBeGreaterThan(0);
  expect(b.length).toBeGreaterThan(0);
  // Measure the smaller angle between the lines, independent of the chain's traversal direction.
  return (Math.atan2(Math.abs(a.x * b.y - a.y * b.x), Math.abs(a.x * b.x + a.y * b.y)) * 180) / Math.PI;
}

async function selected(select: Locator, name: string) {
  await expect(select.getByRole("option", { name, exact: true, selected: true })).toHaveCount(1);
}

async function pickEdge(page: Page, edge: Locator) {
  // Opening Constraints resizes the sheet. Pick the midpoint in its current screen coordinates.
  const box = await edge.boundingBox();
  if (!box) throw new Error("Missing sketch edge");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function conflictingSides({ page }: { page: Page }, info: TestInfo) {
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  const outline = page.getByRole("img", { name: "XY sketch canvas" }).locator("rect.cad-editor-sketch-outline");
  const checkSize = async () => {
    await expect(outline).toHaveAttribute("x", "0");
    await expect(outline).toHaveAttribute("y", "-28");
    await expect(outline).toHaveAttribute("width", "48");
    await expect(outline).toHaveAttribute("height", "28");
  };
  await rectangle.getByLabel("Width").fill("48 mm");
  await rectangle.getByLabel("Height").fill("28 mm");
  await checkSize();
  await page.getByRole("button", { name: "Constraints", exact: true }).click();
  const form = page.getByRole("form", { name: "Constraints" });
  await selected(form.getByLabel("First edge"), "Bottom edge");
  await selected(form.getByLabel("Second edge"), "Right edge");
  await form.getByRole("button", { name: "Make sides equal" }).click();
  const alert = form.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toHaveAttribute("data-conflict", "equal");
  await info.attach("Unequal driving dimensions", { body: await page.screenshot(), contentType: "image/png" });
  await form.getByRole("button", { name: "Keep dimensions" }).click();
  await expect(form).toBeHidden();
  await expect(rectangle).toBeVisible();
  await checkSize();
  await finishAndReopen(page, rectangle);
  await checkSize();
}

async function equalLengths({ page }: { page: Page }, info: TestInfo) {
  const { drawing, first, second } = await drawChain(page, 2);
  expect((await vector(first)).length).not.toBeCloseTo((await vector(second)).length);
  const tool = page.getByRole("button", { name: "Constraints", exact: true });
  const form = page.getByRole("form", { name: "Constraints" });
  await tool.press("Enter");
  await form.getByLabel("First edge").selectOption({ label: "Line 1" });
  await form.getByLabel("Second edge").selectOption({ label: "Line 2" });
  await form.getByRole("button", { name: "Equal length", exact: true }).press("Enter");
  await expect(form).toBeHidden();
  await expect(drawing).toBeVisible();
  const checkEqual = async () => {
    expect((await vector(first)).length).toBeCloseTo((await vector(second)).length, 5);
    expect(await angleBetween(first, second)).toBeGreaterThan(10);
  };
  await checkEqual();
  await finishAndReopen(page, drawing);
  await checkEqual();

  await tool.press("Enter");
  const remove = form.getByRole("button", { name: "Remove Equal length from Line 1 and Line 2" });
  await expect(remove).toBeVisible();
  await info.attach("Saved equal nonparallel lines", { body: await page.screenshot(), contentType: "image/png" });
  await remove.press("Enter");
  await finishAndReopen(page, drawing);
  await tool.press("Enter");
  await expect(form).toBeVisible();
  await expect(remove).toHaveCount(0);
  await undoAndReopen(page);
  await checkEqual();
  await tool.press("Enter");
  await expect(remove).toBeVisible();
}

async function editLength({ page }: { page: Page }, info: TestInfo) {
  const { drawing, first, second } = await drawChain(page, 2);
  await finishAndReopen(page, drawing);
  const original = await vector(first);
  const other = await vector(second);
  const dimensions = page.getByRole("form", { name: "Dimensions" });
  await page.getByRole("button", { name: "Dimension", exact: true }).press("Enter");
  const geometry = dimensions.getByLabel("Geometry");
  const edit = async (value: string) => {
    await geometry.selectOption({ label: "Line 1" });
    await dimensions.getByRole("button", { name: /^Edit length ·/ }).press("Enter");
    await dimensions.getByLabel("Length").fill(value);
  };
  await edit("32 mm");
  const preview = page.getByRole("img", { name: "XY sketch canvas" }).locator("line[data-preview]").first();
  expect((await vector(preview)).length).toBeCloseTo(32, 5);
  await page.keyboard.press("Escape");
  await expect(geometry).toBeVisible();
  expect(await vector(first)).toEqual(original);

  await edit("18 mm");
  expect((await vector(preview)).length).toBeCloseTo(18, 5);
  await info.attach("Line length preview", { body: await page.screenshot(), contentType: "image/png" });
  await dimensions.getByRole("button", { name: "Set dimension" }).press("Enter");
  await expect(dimensions).toBeHidden();
  expect((await vector(first)).length).toBeCloseTo(18, 5);
  await finishAndReopen(page, drawing);
  expect((await vector(first)).length).toBeCloseTo(18, 5);
  expect((await vector(second)).length).toBeCloseTo(other.length, 5);
  await undoAndReopen(page);
  expect(await vector(first)).toEqual(original);
}

async function angleAndDistance({ page }: { page: Page }, info: TestInfo) {
  const { drawing, first, second, third } = await drawChain(page, 3);
  const tool = page.getByRole("button", { name: "Constraints", exact: true });
  const card = page.getByRole("form", { name: "Constraints" });
  await tool.click();
  await card.getByRole("button", { name: "Angle", exact: true }).click();
  await card.getByLabel("Angle").fill("60");
  await card.getByLabel("Angle").press("Enter");
  await expect(card).toBeHidden();
  const a = await vector(first);
  const b = await vector(second);
  // At a shared vertex the first ray points back along the first segment.
  expect(-(a.x * b.x + a.y * b.y) / (a.length * b.length)).toBeCloseTo(0.5, 6);
  await tool.press("Enter");
  await card.getByLabel("Second edge").selectOption({ label: "Line 3" });
  await card.getByRole("button", { name: "Parallel", exact: true }).press("Enter");
  await expect(card).toBeHidden();
  await tool.press("Enter");
  await card.getByLabel("Second edge").selectOption({ label: "Line 3" });
  await card.getByRole("button", { name: "Distance", exact: true }).click();
  await card.getByLabel("Distance").fill("12 mm");
  await info.attach("Distance preview", { body: await page.screenshot(), contentType: "image/png" });
  await card.getByLabel("Distance").press("Enter");
  await expect(card).toBeHidden();
  await finishAndReopen(page, drawing);
  expect(await angleBetween(first, third)).toBeCloseTo(0, 5);
  const span = await vector(second);
  expect(Math.abs(a.x * span.y - a.y * span.x) / a.length).toBeCloseTo(12, 5);
}

for (const viewport of [
  { width: 1024, height: 720 },
  { width: 1360, height: 960 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("keeping conflicting dimensions preserves the 48 × 28 rectangle", conflictingSides);
    test("equal length keeps different directions and undo restores the removed relation", equalLengths);
    test("a line length preview can be cancelled, changed, saved and undone", editLength);
    test("an included angle and a parallel distance drive the same chain", angleAndDistance);

    for (const relation of ["Parallel", "Perpendicular"]) {
      test(`${relation} applies to the selected lines across a reopen and undo`, async ({ page }, info) => {
        const { drawing, first, third } = await drawChain(page, 3);
        await finishAndReopen(page, drawing);
        const original = await angleBetween(first, third);
        expect(original).toBeGreaterThan(10);
        expect(original).toBeLessThan(80);
        const tool = page.getByRole("button", { name: "Constraints", exact: true });
        const form = page.getByRole("form", { name: "Constraints" });
        const firstEdge = form.getByLabel("First edge");
        const secondEdge = form.getByLabel("Second edge");
        const apply = form.getByRole("button", { name: relation, exact: true });
        if (relation === "Parallel") {
          await tool.click();
          await expect(form).toBeVisible();
          await pickEdge(page, third);
          await selected(firstEdge, "Line 3");
          await selected(secondEdge, "Line 2");
          await pickEdge(page, first);
          await selected(firstEdge, "Line 3");
          await selected(secondEdge, "Line 1");
          await info.attach("Pointer-selected pair", { body: await page.screenshot(), contentType: "image/png" });
          await apply.click();
        } else {
          await tool.press("Enter");
          await firstEdge.press("Home");
          await secondEdge.press("End");
          await selected(firstEdge, "Line 1");
          await selected(secondEdge, "Line 3");
          await apply.press("Enter");
        }
        await expect(form).toBeHidden();
        await expect(drawing).toBeVisible();
        const degrees = relation === "Parallel" ? 0 : 90;
        expect(await angleBetween(first, third)).toBeCloseTo(degrees, 4);
        await finishAndReopen(page, drawing);
        expect(await angleBetween(first, third)).toBeCloseTo(degrees, 4);
        await info.attach(`${relation} lines`, { body: await page.screenshot(), contentType: "image/png" });
        await undoAndReopen(page);
        expect(await angleBetween(first, third)).toBeCloseTo(original, 4);
      });
    }
  });
}
