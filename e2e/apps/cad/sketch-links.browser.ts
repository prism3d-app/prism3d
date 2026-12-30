import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import { userSession } from "../session";

const button = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });
const canvas = (page: Page) => page.getByRole("img", { name: "XY sketch canvas" });
const circle = (page: Page) => canvas(page).locator("circle.cad-editor-sketch-outline");
const line = (page: Page) => canvas(page).locator('line[data-segment="line_1"]');
const preview = (page: Page) => canvas(page).locator('[data-projection="preview"]');
const constraints = (page: Page) => page.getByRole("form", { name: "Other constraints", exact: true });

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await button(page, "Blank design").click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
});

async function capture(page: Page, info: TestInfo, name: string) {
  await info.attach(name, { body: await page.screenshot(), contentType: "image/png" });
}

async function start(page: Page, tool: "Circle" | "Line") {
  await expect(button(page, "Sketch")).toBeEnabled();
  await button(page, "Sketch").press("Enter");
  await button(page, "Start sketch").press("Enter");
  await button(page.getByRole("group", { name: "Draw tools" }), tool).press("Enter");
  return page.getByRole("form", { name: tool, exact: true });
}

async function finish(page: Page) {
  const finishSketch = button(page, "Finish sketch");
  await finishSketch.press("Enter");
  await expect(finishSketch).toBeHidden();
}

async function reopen(page: Page, number: number) {
  const step = button(page, `Sketch ${number}`);
  await expect(step).toBeEnabled();
  await step.press("Enter");
  await expect(button(page, "Finish sketch")).toBeEnabled();
}

// The sheet stores millimetres, with positive Y pointing down instead of up.
async function checkCircle(outline: Locator, x: number, y: number, radius: number) {
  await expect(outline).toHaveAttribute("cx", String(x));
  await expect(outline).toHaveAttribute("cy", String(-y));
  await expect(outline).toHaveAttribute("r", String(radius));
}

async function drawCircle(page: Page, x: number, y: number, diameter: number) {
  const form = await start(page, "Circle");
  await form.getByLabel("Center X").fill(`${x} mm`);
  await form.getByLabel("Center Y").fill(`${y} mm`);
  await form.getByLabel("Diameter").fill(`${diameter} mm`);
  await button(form, "Place circle").press("Enter");
  await expect(button(form, "Finish sketch")).toBeEnabled();
  await checkCircle(circle(page), x, y, diameter / 2);
}

async function twoCircles(page: Page) {
  await drawCircle(page, 8, 10, 12);
  await expect(button(page, "Other constraints")).toHaveCount(0);
  await finish(page);
  await drawCircle(page, -14, -8, 6);
}

async function drawHorizontal(page: Page, length: number, y: 0 | 10) {
  const form = await start(page, "Line");
  const cursor = page.getByRole("application", { name: "XY sketch canvas" });
  if (y === 10) await cursor.press("Shift+ArrowUp");
  await cursor.press("Enter");
  await form.getByLabel("Length").fill(`${length} mm`);
  await form.getByLabel("Angle").fill("0");
  await form.getByLabel("Angle").press("Enter");
  await expect(line(page)).toHaveAttribute("x2", String(length));
  await expect(line(page)).toHaveAttribute("y2", String(-y));
}

async function selected(select: Locator, name: string) {
  await expect(select.getByRole("option", { name, exact: true, selected: true })).toHaveCount(1);
}

async function choose(page: Page, relation: string, moving: string, fixed: string) {
  await button(page, "Other constraints").press("Enter");
  const form = constraints(page);
  await form.getByLabel("Relation").selectOption({ label: relation });
  await form.getByLabel("Moving geometry").selectOption({ label: moving });
  await form.getByLabel("Fixed geometry").selectOption({ label: `Sketch 1 · ${fixed}` });
  return form;
}

async function applyAndReopen(page: Page, relation: string) {
  await button(constraints(page), `Apply ${relation}`).press("Enter");
  await expect(constraints(page)).toBeHidden();
  await finish(page);
  await reopen(page, 2);
}

async function checkSavedLink(page: Page, relation: string) {
  await button(page, "Other constraints").press("Enter");
  await expect(button(constraints(page), `Remove ${relation}`)).toBeVisible();
}

async function concentric({ page }: { page: Page }, info: TestInfo) {
  await twoCircles(page);
  const tool = button(page, "Other constraints");
  const form = constraints(page);
  const remove = button(form, "Remove Concentric");
  const showPreview = async () => {
    await tool.press("Enter");
    const relation = form.getByLabel("Relation");
    await relation.pressSequentially("co");
    await selected(relation, "Concentric");
    await selected(form.getByLabel("Moving geometry"), "Circle");
    await selected(form.getByLabel("Fixed geometry"), "Sketch 1 · Circle");
    await expect(remove).toHaveCount(0);
    await checkCircle(circle(page), -14, -8, 3);
    await checkCircle(preview(page).locator("circle"), 8, 10, 3);
  };
  await showPreview();
  await capture(page, info, "Concentric preview and original circle");
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await expect(button(page, "Finish sketch")).toBeEnabled();
  await expect(preview(page)).toHaveCount(0);
  await checkCircle(circle(page), -14, -8, 3);

  await showPreview();
  await applyAndReopen(page, "concentric");
  await checkCircle(circle(page), 8, 10, 3);
  await checkSavedLink(page, "Concentric");
  await capture(page, info, "Saved concentric link");
  await remove.press("Enter");
  await expect(form).toBeHidden();
  await finish(page);
  await reopen(page, 2);
  await tool.press("Enter");
  await expect(form).toBeVisible();
  await expect(remove).toHaveCount(0);

  await page.keyboard.press("Escape");
  await button(page, "Cancel sketch").press("Enter");
  await expect(button(page, "Undo")).toBeEnabled();
  await button(page, "Undo").press("Enter");
  await expect(button(page, "Redo")).toBeEnabled();
  await reopen(page, 2);
  await checkCircle(circle(page), 8, 10, 3);
  await checkSavedLink(page, "Concentric");
}

async function equalRadius({ page }: { page: Page }, info: TestInfo) {
  await twoCircles(page);
  await choose(page, "Equal radius", "Circle", "Circle");
  await checkCircle(preview(page).locator("circle"), -14, -8, 6);
  await applyAndReopen(page, "equal radius");
  await checkCircle(circle(page), -14, -8, 6);
  await button(page, "Cancel sketch").press("Enter");

  // Editing the source distinguishes a live relation from a one-time resize.
  await reopen(page, 1);
  await checkCircle(circle(page), 8, 10, 6);
  await page.getByRole("form", { name: "Circle" }).getByLabel("Diameter").fill("20 mm");
  await finish(page);
  await reopen(page, 2);
  await checkCircle(circle(page), -14, -8, 10);
  await capture(page, info, "Equal radius after resizing Sketch 1");
}

async function pick(page: Page, x: number, y: number) {
  // The constraints card can resize the sheet. Map the sketch point through its current viewBox.
  const point = await canvas(page).evaluate(
    (sheet, position) => {
      const matrix = sheet instanceof SVGSVGElement && sheet.getScreenCTM();
      if (!matrix) throw new Error("Missing sketch canvas transform");
      const screen = new DOMPoint(position.x, -position.y).matrixTransform(matrix);
      return { x: screen.x, y: screen.y };
    },
    { x, y },
  );
  await page.mouse.click(point.x, point.y);
}

async function tangent({ page }: { page: Page }, info: TestInfo) {
  await drawCircle(page, 8, 10, 12);
  await finish(page);
  await drawCircle(page, 18, 10, 8);
  await finish(page);
  await drawHorizontal(page, 30, 0);
  await button(page, "Other constraints").click();
  const form = constraints(page);
  await form.getByLabel("Relation").selectOption({ label: "Tangent" });
  const fixed = form.getByLabel("Fixed geometry");
  await fixed.selectOption({ label: "Sketch 1 · Circle" });
  await pick(page, 15, 0);
  await selected(form.getByLabel("Moving geometry"), "Line 1");
  // The two rims share this point. Don't silently guess which sketch to use.
  await pick(page, 14, 10);
  await expect(form.getByRole("alert")).toBeVisible();
  await capture(page, info, "Ambiguous pick at touching rims");
  await pick(page, 22, 10);
  await expect(form.getByRole("alert")).toBeHidden();
  await selected(fixed, "Sketch 2 · Circle");
  await expect(preview(page).locator("line")).toHaveAttribute("y1", "-6");
  await capture(page, info, "Tangent to the pointer-selected circle");
  await button(form, "Apply tangent").click();
  await expect(form).toBeHidden();
  await finish(page);
  await reopen(page, 3);
  // The lower tangent to the second circle is at y = 6, not the first circle's y = 4.
  await expect(line(page)).toHaveAttribute("y1", "-6");
  await expect(line(page)).toHaveAttribute("y2", "-6");
  await checkSavedLink(page, "Tangent");
}

async function touching({ page }: { page: Page }, info: TestInfo) {
  await drawHorizontal(page, 24, 10);
  await finish(page);
  await drawHorizontal(page, 14, 0);
  await choose(page, "Touching", "Line 1 start", "Line 1 end");
  await applyAndReopen(page, "touching");
  await expect(line(page)).toHaveAttribute("x1", "24");
  await expect(line(page)).toHaveAttribute("y1", "-10");
  await expect(line(page)).toHaveAttribute("x2", "38");
  await expect(line(page)).toHaveAttribute("y2", "-10");
  await checkSavedLink(page, "Touching");
  await capture(page, info, "Line starting at the earlier endpoint");
}

async function midpoint({ page }: { page: Page }, info: TestInfo) {
  await drawHorizontal(page, 24, 10);
  await finish(page);
  await drawCircle(page, -14, -8, 6);
  await choose(page, "Midpoint", "Circle center", "Line 1");
  await checkCircle(preview(page).locator("circle"), 12, 10, 3);
  await capture(page, info, "Circle centered at the midpoint of Sketch 1");
  await applyAndReopen(page, "midpoint");
  await checkCircle(circle(page), 12, 10, 3);
  await checkSavedLink(page, "Midpoint");
}

async function symmetric({ page }: { page: Page }, info: TestInfo) {
  await twoCircles(page);
  await button(page, "Construction line").press("Enter");
  const guide = page.getByRole("form", { name: "Construction line" });
  await guide.getByLabel("Start X").fill("2");
  await guide.getByLabel("Start Y").fill("-20");
  await guide.getByLabel("End X").fill("2");
  await guide.getByLabel("End Y").fill("20");
  await guide.getByLabel("End Y").press("Enter");
  await expect(canvas(page).locator("line[data-construction]")).toHaveCount(1);
  await button(guide, "Done").press("Enter");
  const form = await choose(page, "Symmetric", "Circle center", "Circle center");
  await form.getByLabel("Construction axis").press("Home");
  // Reflect (8, 10) about x = 2, not the origin.
  await checkCircle(preview(page).locator("circle"), -4, 10, 3);
  await capture(page, info, "Symmetric centers across a construction line");
  await applyAndReopen(page, "symmetric");
  await checkCircle(circle(page), -4, 10, 3);
  await checkSavedLink(page, "Symmetric");
}

for (const viewport of [
  { width: 1024, height: 720 },
  { width: 1360, height: 960 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test("the keyboard cancels a concentric preview, saves the link and undoes its removal", concentric);
    test("equal radius follows an earlier diameter change without moving the center", equalRadius);
    test("a clear pointer pick after an ambiguous one makes a line tangent to the chosen circle", tangent);
    test("touching joins the moving start to the earlier end without shortening the line", touching);
    test("midpoint locates a circle center halfway along an earlier line", midpoint);
    test("symmetric reflects the earlier center across the moving sketch's construction axis", symmetric);
  });
}
