import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, changeInEditor } from "./in-editor";

const blocks: readonly Block[] = [
  { name: "Case", type: "block", size: "10 mm" },
  { name: "Lid", type: "block", size: "size" },
];

const visible = (view: ViewportView) => view.bodies.filter((body) => body.visible !== false).length;

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`a body can be hidden from the keyboard without moving the camera, at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await changeInEditor(page, blocks, "24 mm", true);
    const model = page.locator("viewport-view");
    await expect.poll(() => model.evaluate(visible)).toBe(2);
    const panel = page.getByRole("complementary", { name: "Steps" });
    await panel.getByRole("heading", { name: "Bodies" }).click();
    const camera = await model.evaluate((view: ViewportView) => view.camera);
    const rows = panel.getByRole("button", { name: /^(Hide|Show) / });
    await expect(rows).toHaveCount(2);
    await rows.last().press("Enter");
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toHaveAccessibleName(/^Show /);
    await expect.poll(() => model.evaluate(visible)).toBe(1);
    await expect(page.getByText(/^2 bodies · .+ is hidden$/)).toBeVisible();
    expect(await model.evaluate((view: ViewportView) => view.camera)).toEqual(camera);
    const screenshot = info.outputPath(`hidden-${width}.png`);
    await page.screenshot({ path: screenshot });
    await info.attach("hidden", { path: screenshot, contentType: "image/png" });
    await rows.last().press("Space");
    await expect.poll(() => model.evaluate(visible)).toBe(2);
  });
}

test("the panel fades while the model is dragged, but not while it is used from the keyboard", async ({ page }) => {
  await changeInEditor(page, blocks, "24 mm", true);
  const panel = page.getByRole("complementary", { name: "Steps" });
  const canvas = page.locator("viewport-view canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("The view has no size");
  const [x, y] = [box.x + box.width * 0.6, box.y + box.height * 0.6];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 10, { steps: 4 });
  await expect(panel).toHaveCSS("opacity", "0.1");
  await page.mouse.up();
  await expect(panel).toHaveCSS("opacity", "1");

  await panel.locator("summary").first().focus();
  await page.keyboard.press("Tab");
  await page.mouse.move(x, y);
  await page.evaluate(() => {
    const seen: string[] = [];
    const editor = document.querySelector("cad-editor");
    const aside = editor?.querySelector("aside");
    if (!editor || !aside) throw new Error("The editor is not open");
    editor.addEventListener("viewport-motion", () =>
      requestAnimationFrame(() => seen.push(getComputedStyle(aside).opacity)),
    );
    Object.assign(window, { seen });
  });
  await page.mouse.wheel(0, 120);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "seen"))).toEqual(["1", "1"]);
});
