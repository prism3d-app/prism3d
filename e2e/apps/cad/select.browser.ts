import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { type Block, changeInEditor } from "./in-editor";

type Point = readonly [x: number, y: number, z: number];

const upright = (one: number, other: number) => ({
  kind: "edge",
  faces: [`s_plate/side/side_${one}`, `s_plate/side/side_${other}`],
});

/** A plate with a hole and round corners. Its width is the size that changes. */
const plate: readonly Block[] = [
  { id: "s_plate", name: "Case", type: "plate", input: { wide: "size", deep: "30 mm", thick: "10 mm" } },
  { id: "s_hole", name: "Hole", type: "hole", input: { x: "12 mm", y: "15 mm", radius: "5 mm" } },
  {
    id: "s_round",
    name: "Round corners",
    type: "rounding",
    input: { radius: "4 mm", edges: [upright(1, 2), upright(2, 3), upright(3, 4), upright(1, 4)] },
  },
];
const front: Point = [30, 0, 5];
const top: Point = [35, 15, 10];
const frontEdge: Point = [30, 0, 10];
/** Below the front of the model, where no panel lies over the view. */
const beside: Point = [30, -14, 0];

const model = (page: Page) => page.locator("viewport-view");
const status = (page: Page) => page.getByRole("status", { name: "Selection" });
const about = (page: Page) => page.locator(".cad-editor-about");
const cameraOf = (page: Page) => model(page).evaluate((view: ViewportView) => view.camera);
const rightOf = (page: Page) =>
  model(page).evaluate((view: ViewportView) => {
    const points = view.bodies[0]?.geometry.points ?? [];
    let right = -Infinity;
    for (let at = 0; at < points.length; at += 3) right = Math.max(right, points[at] ?? -Infinity);
    return right;
  });

/** Where a point of the model is on the page. */
async function placeOf(page: Page, point: Point) {
  const place = await model(page).evaluate((view: ViewportView, at) => {
    const box = view.querySelector("canvas")?.getBoundingClientRect();
    const seen = view.sight?.place(at);
    return box && seen && { x: box.x + seen[0], y: box.y + seen[1] };
  }, point);
  if (!place) throw new Error("The model is not in view");
  return place;
}

async function pointAt(page: Page, point: Point) {
  const { x, y } = await placeOf(page, point);
  await page.mouse.move(x, y);
}

async function click(page: Page, point: Point, options: Parameters<Page["mouse"]["click"]>[2] = {}) {
  const { x, y } = await placeOf(page, point);
  await page.mouse.click(x, y, options);
}

async function open(page: Page) {
  await changeInEditor(page, plate, "60 mm", true);
  // The command can be accepted while the viewport still shows the original 20 mm plate.
  await expect.poll(() => rightOf(page)).toBe(60);
  await expect.poll(() => model(page).evaluate((view: ViewportView) => view.marks.strokes.length)).toBe(1);
  await model(page).getByRole("button", { name: "Fit" }).click();
}

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`pointing says what a click selects, at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const picture = async (name: string) => {
      const path = info.outputPath(`${name}-${width}.png`);
      await page.screenshot({ path });
      await info.attach(name, { path, contentType: "image/png" });
    };
    await pointAt(page, front);
    await expect(status(page)).toHaveText("Nothing selected");
    await expect(about(page)).toHaveText("Pointing at Front face, Body 1");
    await picture("pointing");

    await click(page, top);
    await pointAt(page, beside);
    await expect(status(page)).toHaveText("Top face, Body 1");
    await expect(about(page)).toHaveText("1 face");
    await picture("face");

    await click(page, frontEdge);
    await expect(status(page)).toHaveText("Front top edge, Body 1");
    await page.keyboard.down("Shift");
    await click(page, front);
    await pointAt(page, beside);
    await expect(status(page)).toHaveText("1 face, 1 edge");
    await expect(about(page)).toHaveText("Front top edge, Front face · Body 1");
    await picture("several");
    await click(page, front);
    await page.keyboard.up("Shift");
    await expect(status(page)).toHaveText("Front top edge, Body 1");

    await page.keyboard.press("Escape");
    await expect(status(page)).toHaveText("Nothing selected");
    await click(page, top);
    await expect(status(page)).toHaveText("Top face, Body 1");
    await click(page, beside);
    await expect(status(page)).toHaveText("Nothing selected");
    await expect(about(page)).toHaveText("1 body");
  });
}

test("a double-click on an edge selects all the way around the round corners", async ({ page }, info) => {
  await open(page);
  await click(page, frontEdge, { clickCount: 2 });
  await expect(status(page)).toHaveText("8 edges");
  await pointAt(page, beside);
  const path = info.outputPath("run.png");
  await page.screenshot({ path });
  await info.attach("run", { path, contentType: "image/png" });
});

test("a drag that starts on the model turns it and selects nothing", async ({ page }) => {
  await open(page);
  const before = await cameraOf(page);
  const { x, y } = await placeOf(page, top);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 15, { steps: 4 });
  await page.mouse.up();
  await expect(status(page)).toHaveText("Nothing selected");
  expect((await cameraOf(page)).angles).not.toEqual(before.angles);
});

test("the selection stays on the same parts through a rebuild, and lets go of one that is gone", async ({ page }) => {
  await open(page);
  await click(page, front);
  await page.keyboard.down("Shift");
  await click(page, frontEdge);
  await page.keyboard.up("Shift");
  await expect(status(page)).toHaveText("1 face, 1 edge");
  const change = (command: object) =>
    page.locator("cad-editor").evaluate((editor, command) => Reflect.get(editor, "design").run(command), command);
  await change({ type: "parameter.change", parameter: "p_size", value: "90 mm" });
  await expect.poll(() => rightOf(page)).toBe(90);
  await expect(status(page)).toHaveText("1 face, 1 edge");
  const marked = await model(page).evaluate((view: ViewportView) => Math.max(...(view.marks.strokes[1]?.points ?? [])));
  expect(marked).toBe(86);

  // Without the round corners the edge is another one, but the face is still the same.
  await click(page, [87.2, 1.2, 5]);
  await expect(status(page)).toHaveText(/^Round face/);
  await change({ type: "step.remove", step: "s_round" });
  await expect(status(page)).toHaveText("Nothing selected");
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true });

  test("a tap selects, with more room around an edge", async ({ page }) => {
    await open(page);
    const { x, y } = await placeOf(page, frontEdge);
    await page.touchscreen.tap(x, y - 10);
    await expect(status(page)).toHaveText("Front top edge, Body 1");
    const away = await placeOf(page, beside);
    await page.touchscreen.tap(away.x, away.y);
    await expect(status(page)).toHaveText("Nothing selected");
  });
});
