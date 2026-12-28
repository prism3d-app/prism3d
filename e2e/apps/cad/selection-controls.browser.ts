import { expect, type Page, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, changeInEditor } from "./in-editor";

const caseBlock: Block = { id: "s_case", name: "Case", type: "block", size: "40 mm" };
const insertBlock: Block = { id: "s_insert", name: "Insert", type: "block", size: "25 mm" };
const editor = (page: Page) => page.locator("cad-editor");
const view = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => view(page).locator("canvas");
const menu = (page: Page) => page.getByRole("menu", { name: "Model selection" });
const picked = (page: Page) =>
  editor(page).evaluate((element: CadEditor) =>
    element.design?.drawing.selection.picked.map(({ body, kind }) => [body, kind]),
  );

async function open(page: Page, blocks: readonly Block[] = [caseBlock]) {
  await changeInEditor(page, blocks, "40 mm", true);
  await expect.poll(() => view(page).evaluate((model: ViewportView) => model.marks.strokes.length)).toBe(blocks.length);
  await canvas(page).press("1");
  await view(page).getByRole("button", { name: "Fit" }).click();
}

async function position(page: Page, point: readonly [number, number, number]) {
  const at = await view(page).evaluate((model: ViewportView, point) => {
    const rect = model.querySelector("canvas")?.getBoundingClientRect();
    const seen = model.sight?.place(point);
    return rect && seen && { x: rect.left + seen[0], y: rect.top + seen[1] };
  }, point);
  if (!at) throw new Error("The model is not in view");
  return at;
}

async function dragBox(page: Page, from: number, to: number) {
  const start = await position(page, [from, 30, 40]);
  const end = await position(page, [to, 10, 40]);
  await page.mouse.move(start.x, start.y);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 3 });
  await page.keyboard.up("Shift");
}

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`the Bodies list reaches a hidden-by-geometry face and its edge by keyboard at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, [caseBlock, insertBlock]);
    const panel = page.getByRole("complementary", { name: "Steps" });
    await panel.locator("summary").filter({ hasText: "Bodies" }).press("Enter");
    await panel.getByRole("button", { name: "Body 2", exact: true }).press("Enter");
    await expect.poll(() => picked(page)).toEqual([["s_insert/1", "body"]]);
    await panel.getByRole("button", { name: "Expand Body 2" }).press("Enter");
    await panel.getByRole("button", { name: "Bottom face", exact: true }).press("Space");
    await expect.poll(() => picked(page)).toEqual([["s_insert/1", "face"]]);
    await panel.getByRole("button", { name: "Expand Bottom face" }).press("Enter");
    const edge = panel.getByRole("button", { name: "Front bottom edge", exact: true });
    await edge.press("Enter");
    await expect(edge).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => picked(page)).toEqual([["s_insert/1", "edge"]]);
    await edge.press("Shift+F10");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(edge).toBeFocused();
    await expect(edge).toHaveAttribute("aria-pressed", "true");
  });

  test(`keyboard focus previews a part without selecting it at ${width}`, async ({ page, browserName }, info) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const panel = page.getByRole("complementary", { name: "Steps" });
    await panel.locator("summary").filter({ hasText: "Bodies" }).press("Enter");
    await panel.getByRole("button", { name: "Expand Body 1" }).press("Enter");
    await panel.getByRole("button", { name: "Expand Top face" }).press("Enter");

    const face = panel.getByRole("button", { name: "Top face", exact: true });
    await page.keyboard.press("Tab");
    await expect(face).toBeFocused();
    const footer = editor(page).locator("footer");
    await expect(footer.getByText("Focus on Top face, Body 1 · Space selects", { exact: true })).toBeVisible();
    await expect(footer.getByRole("status", { name: "Selection" })).toHaveText("Nothing selected");
    const previewed = () =>
      view(page).evaluate(({ marks }: ViewportView) => marks.strokes.some(({ dash }) => dash !== undefined));
    await expect.poll(previewed).toBe(true);
    if (browserName === "chromium") {
      const path = info.outputPath("keyboard-focus.png");
      await page.screenshot({ path });
      await info.attach("Keyboard focus", { path, contentType: "image/png" });
    }

    await page.keyboard.press("Space");
    await expect(face).toHaveAttribute("aria-pressed", "true");
    const edge = panel.getByRole("button", { name: "Front top edge", exact: true });
    await edge.press("Shift+F10");
    await menu(page).getByRole("menuitem", { name: "Front top edge, Body 1" }).press("Shift+Enter");
    await expect(edge).toBeFocused();
    await expect(edge).toHaveAttribute("aria-pressed", "true");
    await expect(footer.getByRole("status", { name: "Selection" })).toHaveText("1 face, 1 edge");
    await edge.press("Shift+Space");
    await expect(edge).toHaveAttribute("aria-pressed", "false");
    await expect(face).toHaveAttribute("aria-pressed", "true");

    await view(page).getByRole("button", { name: "Fit", exact: true }).focus();
    await expect(footer.getByText(/Focus on /)).toHaveCount(0);
    await expect.poll(previewed).toBe(false);
    await expect(footer.getByRole("status", { name: "Selection" })).toHaveText("Top face, Body 1");
  });
}

test("the part menu selects a covered face and changes visibility without editing the design", async ({ page }) => {
  await open(page, [caseBlock, insertBlock]);
  const at = await position(page, [18, 16, 40]);
  const rightClick = () => page.mouse.click(at.x, at.y, { button: "right" });
  const visible = () =>
    view(page).evaluate((model: ViewportView) =>
      model.bodies.filter(({ visible }) => visible !== false).map(({ id }) => id),
    );
  await rightClick();
  await expect(menu(page)).toBeVisible();
  await page.getByRole("heading", { name: "CAD", exact: true }).click();
  await expect(menu(page)).toBeHidden();
  const state = () => editor(page).evaluate((element: CadEditor) => element.design?.shown.state.number);
  const before = await state();
  await rightClick();
  await menu(page).getByRole("menuitem", { name: "Top face, Body 2", exact: true }).click();
  await expect.poll(() => picked(page)).toEqual([["s_insert/1", "face"]]);
  await rightClick();
  await menu(page).getByRole("menuitem", { name: "Select body" }).press("Enter");
  await expect.poll(() => picked(page)).toEqual([["s_case/1", "body"]]);
  await rightClick();
  await menu(page).getByRole("menuitem", { name: "Show only this" }).click();
  await expect.poll(visible).toEqual(["s_case/1"]);
  await rightClick();
  await menu(page).getByRole("menuitem", { name: "Hide", exact: true }).click();
  await expect.poll(visible).toEqual([]);
  await expect.poll(() => picked(page)).toEqual([]);
  expect(await state()).toBe(before);
});

test("a selection box contains left to right and crosses right to left without moving the camera", async ({ page }) => {
  await open(page);
  const camera = () => view(page).evaluate((model: ViewportView) => model.camera);
  const before = await camera();
  const box = page.locator(".cad-editor-selection-box");
  await dragBox(page, 10, 30);
  await expect(box).toHaveCSS("border-top-style", "solid");
  await page.mouse.up();
  await expect(box).toHaveCount(0);
  await expect.poll(() => picked(page)).toEqual([]);

  await dragBox(page, 30, 10);
  await expect(box).toHaveCSS("border-top-style", "dashed");
  await page.mouse.up();
  await expect.poll(() => picked(page)).toEqual([["s_case/1", "face"]]);

  await dragBox(page, 10, 30);
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => picked(page)).toEqual([["s_case/1", "face"]]);
  expect(await camera()).toEqual(before);
});

test("a tool asking for edges ignores faces and toggles edges without Shift", async ({ page }) => {
  await open(page);
  await editor(page).evaluate((element: CadEditor) => element.requestParts("edge"));
  const click = async (at: readonly [number, number, number]) => {
    const { x, y } = await position(page, at);
    await page.mouse.click(x, y);
  };
  await click([20, 20, 40]);
  await expect.poll(() => picked(page)).toEqual([]);
  await click([20, 0, 40]);
  await click([40, 20, 40]);
  await expect
    .poll(() => picked(page))
    .toEqual([
      ["s_case/1", "edge"],
      ["s_case/1", "edge"],
    ]);
  await click([20, 0, 40]);
  await expect.poll(() => picked(page)).toEqual([["s_case/1", "edge"]]);
});
