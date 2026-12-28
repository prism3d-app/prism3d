import { expect, type Locator, type Page, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { canCheckPixels } from "../../viewport-support";
import { type Block, changeInEditor } from "./in-editor";

type Point = readonly [number, number, number];
const plate: readonly Block[] = [
  { id: "s_plate", name: "Case", type: "plate", input: { wide: "60 mm", deep: "30 mm", thick: "10 mm" } },
  { id: "s_hole", name: "Screw hole", type: "hole", input: { x: "12 mm", y: "15 mm", radius: "5 mm" } },
];

const editor = (page: Page) => page.locator("cad-editor");
const model = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => model(page).locator("canvas");
const section = (page: Page) => page.getByRole("button", { name: "Section", exact: true });
const card = (page: Page) => page.getByRole("form", { name: "Section view" });
const distance = (page: Page) => card(page).getByRole("textbox", { name: "Distance" });
const plane = (page: Page) => model(page).evaluate((view: ViewportView) => view.appearance.clip ?? null);
const caps = (page: Page) => model(page).evaluate((view: ViewportView) => view.appearance.caps?.length ?? 0);

async function open(page: Page) {
  await changeInEditor(page, plate, "20 mm", true);
  await expect.poll(() => model(page).evaluate((view: ViewportView) => view.marks.strokes.length)).toBe(1);
  await model(page).getByRole("button", { name: "Fit" }).click();
}

async function pointOn(view: Locator, point: Point) {
  const place = await view.evaluate((model: ViewportView, point) => model.sight?.place(point), point);
  if (!place) throw new Error("The CAD view is missing");
  return place;
}

async function setDistance(page: Page, value: string) {
  await distance(page).fill(value);
  await distance(page).press("Enter");
}

const stateOf = (page: Page) =>
  editor(page).evaluate((element: CadEditor) => ({
    state: element.design?.shown.state,
    canUndo: element.design?.shown.canUndo,
    canRedo: element.design?.shown.canRedo,
  }));

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`Section here anchors to a flat face and moves without editing, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const before = await stateOf(page);
    const [x, y] = await pointOn(model(page), [36, 0, 5]);
    await canvas(page).click({ position: { x, y }, button: "right" });
    await page.getByRole("menuitem", { name: "Section here" }).click();
    await expect(section(page)).toHaveAttribute("aria-pressed", "true");
    await expect(card(page).getByRole("combobox", { name: "Cut at" })).toHaveValue("face");
    await expect.poll(() => plane(page)).toEqual({ normal: [0, -1, 0], offset: 0 });
    await expect.poll(() => caps(page)).toBe(0);

    await setDistance(page, "8 mm");
    await expect.poll(() => plane(page)).toEqual({ normal: [0, -1, 0], offset: -8 });
    await expect.poll(() => caps(page)).toBe(1);
    await setDistance(page, "18 deg");
    await expect(distance(page)).toHaveAttribute("aria-invalid", "true");
    await expect.poll(() => plane(page)).toEqual({ normal: [0, -1, 0], offset: -8 });

    const arrow = page.getByRole("button", { name: "Move section plane" });
    await arrow.press("ArrowRight");
    await expect.poll(() => plane(page)).toEqual({ normal: [0, -1, 0], offset: -9 });
    await expect(distance(page)).toHaveAttribute("aria-invalid", "false");
    await card(page).getByRole("button", { name: "Flip" }).press("Enter");
    await expect.poll(() => plane(page)).toEqual({ normal: [0, 1, 0], offset: 9 });
    await expect.poll(() => caps(page)).toBe(1);
    await card(page).getByRole("button", { name: "Close" }).press("Escape");
    await expect(card(page)).toBeHidden();
    await expect(section(page)).toBeFocused();
    await expect.poll(() => plane(page)).toBeNull();
    expect(await stateOf(page)).toEqual(before);
  });
}

test("a section follows the drag arrow without turning the model", async ({ page }) => {
  await open(page);
  await section(page).click();
  await expect.poll(() => caps(page)).toBe(1);
  const camera = () => model(page).evaluate((view: ViewportView) => view.camera);
  const before = await camera();
  const initial = (await plane(page))?.offset;
  const arrow = page.getByRole("button", { name: "Move section plane" });
  const box = await arrow.boundingBox();
  if (!box) throw new Error("The section arrow is not visible");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 12, y + 12, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await plane(page))?.offset).not.toBe(initial);
  expect(await camera()).toEqual(before);
});

/** Read a few pixels from the screenshot of the real browser compositor, not the WebGL back buffer. */
async function pixels(page: Page, points: readonly Point[]) {
  const locations = await Promise.all(points.map((point) => pointOn(model(page), point)));
  const image = await canvas(page).screenshot({ scale: "css" });
  return page.evaluate(
    async ({ bytes, locations }) => {
      const png = Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([png], { type: "image/png" }));
      const context = document.createElement("canvas").getContext("2d");
      if (!context) throw new Error("No 2D screenshot context");
      context.canvas.width = bitmap.width;
      context.canvas.height = bitmap.height;
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      return locations.map(([x, y]) => [...context.getImageData(Math.round(x), Math.round(y), 1, 1).data]);
    },
    { bytes: image.toString("base64"), locations },
  );
}

test("the cut shows solid material, leaves the hole open and respects hidden bodies", async ({
  page,
  browserName,
}, info) => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await open(page);
  const graphics = await canCheckPixels(model(page), browserName, info);
  await canvas(page).press("1");
  await model(page).getByRole("button", { name: "Fit" }).click();
  const spots: readonly Point[] = [
    [42, 16, 5],
    [12, 15, 5],
    [42, 33, 5],
  ];
  const [original] = graphics ? await pixels(page, spots) : [];
  await section(page).press("Enter");
  await card(page).getByRole("combobox", { name: "Cut at" }).selectOption("top");
  await expect.poll(() => plane(page)).toEqual({ normal: [0, 0, 1], offset: 5 });
  await expect.poll(() => caps(page)).toBe(1);

  if (graphics) {
    await expect
      .poll(async () => {
        const [material, hole, outside] = await pixels(page, spots);
        return { material, hole, outside };
      })
      .not.toMatchObject({ material: original });
    const [material, hole, outside] = await pixels(page, spots);
    expect(material).not.toEqual(outside);
    expect(hole).toEqual(outside);
  }

  await page.getByRole("heading", { name: "Bodies" }).click();
  await page.getByRole("button", { name: "Hide Body 1" }).press("Enter");
  await expect.poll(() => caps(page)).toBe(0);
  await page.getByRole("button", { name: "Show Body 1" }).press("Enter");
  await expect.poll(() => caps(page)).toBe(1);
});

test("See-through changes the view without changing the bodies or camera", async ({ page, browserName }, info) => {
  await open(page);
  const graphics = await canCheckPixels(model(page), browserName, info);
  const before = await stateOf(page);
  const camera = await model(page).evaluate((view: ViewportView) => view.camera);
  const see = page.getByRole("button", { name: "See-through" });
  // Focus and pressed-state styling live over the canvas; compare only a point on the part.
  const surface = () => pixels(page, [[40, 15, 10]]);
  const solid = graphics ? await surface() : [];
  await see.press("Space");
  await expect(see).toHaveAttribute("aria-pressed", "true");
  if (graphics) await expect.poll(surface).not.toEqual(solid);
  await see.press("Enter");
  await expect(see).toHaveAttribute("aria-pressed", "false");
  if (graphics) await expect.poll(surface).toEqual(solid);
  expect(await model(page).evaluate((view: ViewportView) => view.camera)).toEqual(camera);
  expect(await stateOf(page)).toEqual(before);
});
