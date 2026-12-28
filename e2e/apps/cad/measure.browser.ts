import { expect, type Page, test } from "@playwright/test";
import type { Units } from "../../../apps/cad/web/src/design/design";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, editorIn, openInEditor } from "./in-editor";

const blocks = [
  { id: "s_case", name: "Case", type: "plate", input: { wide: "40 mm", deep: "30 mm", thick: "10 mm" } },
  { id: "s_insert", name: "Insert", type: "plate", input: { wide: "20 mm", deep: "15 mm", thick: "24 mm" } },
] as const satisfies readonly Block[];

const measure = (page: Page) => page.getByRole("button", { name: "Measure", exact: true });
const card = (page: Page) => page.getByRole("region", { name: "Measure", exact: true });
const state = (page: Page) => editorIn(page).evaluate(({ design }: CadEditor) => design?.shown.state);

async function open(page: Page, steps: readonly Block[] = blocks, units: Units = "mm") {
  await openInEditor(page, steps, units);
  await expect
    .poll(() => page.locator("viewport-view").evaluate(({ bodies }: ViewportView) => bodies.length))
    .toBeGreaterThan(0);
  await measure(page).press("Enter");
  await expect(card(page)).toContainText("Select a body");
  const panel = page.getByRole("complementary", { name: "Steps" });
  await panel.locator("summary").filter({ hasText: "Bodies" }).press("Enter");
  return panel;
}

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`Measure reads an edge and then two faces across bodies without changing the design at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const panel = await open(page);
    const before = await state(page);
    await panel.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
    await panel.getByRole("button", { name: "Expand Top face", exact: true }).press("Enter");
    await panel.getByRole("button", { name: "Front top edge", exact: true }).press("Space");
    await expect(card(page).getByText("40 mm", { exact: true })).toBeVisible();

    const selector = (name: string) => panel.locator(".cad-editor-body").filter({ hasText: name });
    const face = (name: string) => selector(name).getByRole("button", { name: "Top face", exact: true });
    // Clear the edge, then pick two faces without Shift, including the top face covered by the other body.
    await page.keyboard.press("Escape");
    await expect(card(page)).toContainText("Select a body");
    await face("Body 1").press("Space");
    await expect(card(page).getByText("1,200 mm²", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Expand Body 2", exact: true }).press("Enter");
    await face("Body 2").press("Space");
    await expect(card(page)).toContainText("Shortest distance");
    await expect(card(page).getByText("14 mm", { exact: true })).toBeVisible();
    await expect(card(page).getByText("0°", { exact: true })).toBeVisible();
    expect(await state(page)).toEqual(before);
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();

    await page.keyboard.press("Escape");
    await expect(card(page)).toContainText("Select a body");
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);
    await expect(measure(page)).toBeFocused();
  });

  test(`picking a whole body reads its size and solid volume at ${width}`, async ({ page, browserName }, info) => {
    await page.setViewportSize({ width, height });
    const panel = await open(page);
    const before = await state(page);
    await panel.getByRole("button", { name: "Body 1", exact: true }).press("Enter");
    await expect(card(page).getByText("40 × 30 × 10 mm", { exact: true })).toBeVisible();
    await expect(card(page).getByText("12 cm³", { exact: true })).toBeVisible();
    if (browserName === "chromium") {
      const path = info.outputPath("body-measurement.png");
      await page.screenshot({ path });
      await info.attach("Body measurement", { path, contentType: "image/png" });
    }
    await panel.getByRole("button", { name: "Body 2", exact: true }).press("Enter");
    await expect(card(page).getByText("20 × 15 × 24 mm", { exact: true })).toBeVisible();
    await expect(card(page).getByText("7.2 cm³", { exact: true })).toBeVisible();
    expect(await state(page)).toEqual(before);
  });
}

test("Copy includes the value and unit displayed by Measure @chromium", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const panel = await open(page);
  await panel.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
  await panel.getByRole("button", { name: "Expand Top face", exact: true }).press("Enter");
  await panel.getByRole("button", { name: "Front top edge", exact: true }).press("Space");
  await card(page).getByRole("button", { name: "Copy length" }).press("Enter");
  await expect(card(page).getByText("Copied.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("40 mm");
});

test("a cylindrical face shows radius, diameter and area", async ({ page }) => {
  // The hole fixture cuts s_plate/1.
  const panel = await open(page, [
    { ...blocks[0], id: "s_plate" },
    { id: "s_hole", name: "Bore", type: "hole", input: { x: "20 mm", y: "15 mm", radius: "2 mm" } },
  ]);
  await panel.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
  await panel.getByRole("button", { name: "Hole wall", exact: true }).press("Space");
  await expect(card(page).getByText("2 mm", { exact: true })).toBeVisible();
  await expect(card(page).getByText("4 mm", { exact: true })).toBeVisible();
  await expect(card(page).getByText("125.66371 mm²", { exact: true })).toBeVisible();
});

test("the same model dimensions use inches and the displayed volume copies with its unit @chromium", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const panel = await open(page, [{ ...blocks[0], input: { wide: "2 in", deep: "1 in", thick: "0.5 in" } }], "in");
  await panel.getByRole("button", { name: "Body 1", exact: true }).press("Space");
  await expect(card(page).getByText("2 × 1 × 0.5 in", { exact: true })).toBeVisible();
  await card(page).getByRole("button", { name: "Copy volume" }).press("Enter");
  await expect(card(page).getByText("Copied.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("1 in³");
});

test("two viewport clicks read a distance without Shift", async ({ page }) => {
  await open(page);
  const viewport = page.locator("viewport-view");
  await viewport.locator("canvas").press("1");
  await viewport.getByRole("button", { name: "Fit", exact: true }).click();
  for (const point of [
    [34, 24, 10],
    [10, 7.5, 24],
  ] as const) {
    const at = await viewport.evaluate((view: ViewportView, point) => {
      const canvas = view.querySelector("canvas");
      const rect = canvas?.getBoundingClientRect();
      const seen = view.sight?.place(point);
      if (!rect || !seen) return undefined;
      const [x, y] = [rect.left + seen[0], rect.top + seen[1]];
      return document.elementFromPoint(x, y) === canvas ? { x, y } : undefined;
    }, point);
    if (!at) throw new Error("The chosen face is not in view");
    await page.mouse.click(at.x, at.y);
  }
  await expect(card(page).getByText("14 mm", { exact: true })).toBeVisible();
  await editorIn(page).evaluate(async ({ design }: CadEditor) => {
    await design?.run({
      type: "step.change",
      step: "s_insert",
      input: { wide: "20 mm", deep: "15 mm", thick: "28 mm" },
    });
  });
  await expect(card(page).getByText("18 mm", { exact: true })).toBeVisible();
  await expect(card(page).getByText("14 mm", { exact: true })).toHaveCount(0);
});
