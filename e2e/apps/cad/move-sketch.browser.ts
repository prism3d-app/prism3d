import { expect, type Page, type TestInfo, test } from "@playwright/test";
import { userSession } from "../session";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const canvas = (page: Page) => page.getByRole("img", { name: "XY sketch canvas" });
const move = (page: Page) => page.getByRole("form", { name: "Move sketch" });
const rim = (page: Page) => canvas(page).locator("circle.cad-editor-sketch-outline");
const line = (page: Page) => canvas(page).locator("line.cad-editor-sketch-outline").first();

test.beforeEach(async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await button(page, "Blank design").click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
});

async function start(page: Page, tool: "Circle" | "Line") {
  await button(page, "Sketch").press("Enter");
  await button(page, "Start sketch").press("Enter");
  await button(page, tool).press("Enter");
  return page.getByRole("form", { name: tool, exact: true });
}

async function circle(page: Page, x: number, y: number, diameter: number) {
  const card = await start(page, "Circle");
  await card.getByLabel("Center X").fill(String(x));
  await card.getByLabel("Center Y").fill(String(y));
  await card.getByLabel("Diameter").fill(String(diameter));
  await button(page, "Place circle").press("Enter");
  await expect(rim(page)).toHaveAttribute("r", String(diameter / 2));
}

async function finish(page: Page) {
  await button(page, "Finish sketch").press("Enter");
  await expect(button(page, "Finish sketch")).toBeHidden();
}

async function horizontal(page: Page) {
  const card = await start(page, "Line");
  await page.getByRole("application", { name: "XY sketch canvas" }).press("Enter");
  await card.getByLabel("Length").fill("20");
  await button(page, "Accept Horizontal and place").press("Enter");
  await expect(line(page)).toHaveAttribute("x2", "20");
  return card;
}

async function record(page: Page, info: TestInfo, name: string) {
  await info.attach(name, { body: await page.screenshot(), contentType: "image/png" });
}

async function dragCircle({ page }: { page: Page }, info: TestInfo) {
  await circle(page, 0, 0, 20);
  await finish(page);
  await button(page, "Sketch 1").click();
  await button(page, "Move").click();
  const box = await rim(page).boundingBox();
  if (!box) throw new Error("Missing circle");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + box.width / 5, y - box.height / 10, { steps: 4 });
  await expect(rim(page)).toHaveAttribute("data-preview", "");
  await expect(button(page, "Apply move")).toBeDisabled();
  await page.mouse.up();
  await expect(button(page, "Apply move")).toBeEnabled();
  expect(Number(await rim(page).getAttribute("cx"))).toBeCloseTo(4, 0);
  expect(Number(await rim(page).getAttribute("cy"))).toBeCloseTo(-2, 0);
  await expect(rim(page)).toHaveAttribute("r", "10");
  await record(page, info, "Moved circle preview");
  await button(page, "Undo move").click();
  await expect(rim(page)).toHaveAttribute("cx", "0");
  await expect(button(page, "Apply move")).toBeDisabled();
  await move(page).getByLabel("Across").fill("8");
  await page.keyboard.press("Escape");
  await expect(rim(page)).toHaveAttribute("cx", "0");
  await expect(move(page)).toBeHidden();
}

async function translateChain({ page }: { page: Page }, info: TestInfo) {
  const card = await horizontal(page);
  await card.getByLabel("Angle").fill("90");
  await card.getByLabel("Length").fill("20");
  await card.getByLabel("Length").press("Enter");
  await button(page, "Constraints").press("Enter");
  await button(page, "Equal length").press("Enter");
  await finish(page);
  await button(page, "Sketch 1").press("Enter");
  await button(page, "Move").press("Enter");
  const across = move(page).getByLabel("Across");
  await expect(across).toBeFocused();
  await across.fill("4 mm");
  await move(page).getByLabel("Up").fill("15 deg");
  await expect(move(page).getByRole("alert")).toBeVisible();
  await expect(button(page, "Apply move")).toBeDisabled();
  await move(page).getByLabel("Up").fill("-3");
  await expect(line(page)).toHaveAttribute("x1", "4");
  await expect(line(page)).toHaveAttribute("x2", "24");
  await expect(line(page)).toHaveAttribute("y1", "3");
  await record(page, info, "Driving lengths and horizontal direction preserved");
  await move(page).getByLabel("Up").press("Enter");
  await finish(page);
  await button(page, "Sketch 1").press("Enter");
  await expect(canvas(page).locator('[data-segment="line_2"]')).toHaveAttribute("y2", "-17");
  await expect(button(page, "Remove Horizontal from line 1")).toBeVisible();
  await button(page, "Constraints").press("Enter");
  await expect(button(page, "Remove Equal length from Line 1 and Line 2")).toBeVisible();
  await page.keyboard.press("Escape");
  await button(page, "Cancel sketch").click();
  await button(page, "Undo").press("Enter");
  await expect(button(page, "Redo")).toBeEnabled();
  await button(page, "Sketch 1").press("Enter");
  await expect(line(page)).toHaveAttribute("x1", "0");
  await expect(line(page)).toHaveAttribute("y1", "0");
}

async function slide({ page }: { page: Page }, info: TestInfo) {
  await circle(page, 8, 12, 20);
  await finish(page);
  await horizontal(page);
  await button(page, "Other constraints").press("Enter");
  await page.getByRole("combobox", { name: "Relation", exact: true }).selectOption({ label: "Tangent" });
  await button(page, "Apply tangent").press("Enter");
  await button(page, "Move").press("Enter");
  await expect(move(page)).toHaveAttribute("data-definition", "tangent");
  const across = move(page).getByLabel("Across");
  await across.fill("10");
  await expect(move(page).getByRole("alert")).toBeVisible();
  await expect(button(page, "Apply move")).toBeDisabled();
  await expect(line(page)).toHaveAttribute("x1", "0");
  await across.fill("3");
  await expect(line(page)).toHaveAttribute("y1", "-2");
  await record(page, info, "Tangent stays on the finite line");
  await button(page, "Apply move").click();
  await finish(page);
  await button(page, "Sketch 2").click();
  await expect(line(page)).toHaveAttribute("x1", "3");
  await expect(line(page)).toHaveAttribute("x2", "23");
  await expect(line(page)).toHaveAttribute("y1", "-2");
  await button(page, "Other constraints").click();
  await expect(button(page, "Remove Tangent")).toBeVisible();
}

async function pinned({ page }: { page: Page }, info: TestInfo) {
  await circle(page, 8, 12, 20);
  await finish(page);
  await circle(page, 15, 20, 8);
  await button(page, "Other constraints").press("Enter");
  await page.getByRole("combobox", { name: "Relation", exact: true }).selectOption({ label: "Concentric" });
  await button(page, "Apply concentric").press("Enter");
  await finish(page);
  await button(page, "Sketch 2").press("Enter");
  await button(page, "Move").press("Enter");
  await expect(move(page).getByRole("heading", { name: "Position fixed" })).toBeVisible();
  await expect(button(page, "Apply move")).toBeDisabled();
  await expect(canvas(page)).not.toHaveAttribute("data-movable", "");
  await record(page, info, "Fixed center with independent diameter");
  await page.keyboard.press("Escape");
  await expect(rim(page)).toHaveAttribute("cx", "8");
  await expect(rim(page)).toHaveAttribute("cy", "-12");
  await expect(page.getByLabel("Diameter")).toBeEnabled();
}

for (const viewport of [
  { width: 1024, height: 720 },
  { width: 1360, height: 960 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test("dragging previews a circle without resizing and can be undone or cancelled", dragCircle);
    test("keyboard movement preserves both line relations on reopen and undo", translateChain);
    test("sliding a tangent refuses a miss and accepts a smaller offset", slide);
    test("a concentric center is fixed without locking the diameter", pinned);
  });
}
