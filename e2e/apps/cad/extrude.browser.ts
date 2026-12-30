import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

async function sketch(page: Page, circle = false) {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await ready(page);
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  if (circle) {
    await page.getByRole("button", { name: "Circle", exact: true }).press("Enter");
    await page.getByLabel("Diameter").fill("24");
    await page.getByRole("button", { name: "Place circle" }).press("Enter");
  } else {
    await page.getByLabel("Width").fill("48");
    await page.getByLabel("Height").fill("28");
  }
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
  await ready(page);
}

async function ready(page: Page) {
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
}

async function choose(page: Page, name: "Rectangle" | "Circle") {
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  const profile = page.getByRole("button", { name: `Sketch 1 · ${name}` });
  await expect(profile).toBeFocused();
  await profile.press("Enter");
  await expect(page.getByLabel("Depth", { exact: true })).toBeFocused();
}

function clipAround(page: Page, point: readonly [number, number, number]) {
  return page.locator("viewport-view").evaluate((view: ViewportView, point) => {
    const canvas = view.querySelector("canvas");
    const box = canvas?.getBoundingClientRect();
    const at = view.sight?.place(point);
    if (!box || !at) throw new Error("The finished sketch has no viewport");
    const x = Math.floor(box.left + at[0]);
    const y = Math.floor(box.top + at[1]);
    if (document.elementFromPoint(x, y) !== canvas) throw new Error("The outline is outside the drawing area");
    return { x: x - 6, y: y - 6, width: 12, height: 12 };
  }, point);
}

test("exact extrusion previews, refuses zero, reopens and undoes a depth change", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await sketch(page);
  await choose(page, "Rectangle");
  const depth = page.getByLabel("Depth", { exact: true });
  const step = page.getByRole("button", { name: "Extrude 1", exact: true });
  await expect(depth).toHaveValue("10 mm");
  await expect(step).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Extrusion depth handle" })).toBeVisible();
  const fitWidth = () =>
    page
      .locator("polygon.cad-editor-extrude-outline[data-preview]")
      .evaluate((outline) => outline.getBoundingClientRect().width);
  await expect.poll(fitWidth).toBeGreaterThan(160);
  await info.attach("Extrude preview, small desktop", { body: await page.screenshot(), contentType: "image/png" });
  await depth.fill("0 mm");
  await depth.press("Enter");
  await expect(page.getByRole("alert")).toContainText("greater than zero");
  await expect(step).toHaveCount(0);
  await depth.fill("18");
  await depth.press("Enter");
  await expect(step).toBeVisible();
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();

  await step.press("Enter");
  await expect(depth).toHaveValue("18 mm");
  await depth.fill("24 mm");
  await depth.press("Escape");
  await expect(depth).toHaveCount(0);
  await step.press("Enter");
  await expect(depth).toHaveValue("18 mm");
  await depth.fill("24 mm");
  await depth.press("Enter");
  await expect(depth).toHaveCount(0);
  await ready(page);
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await ready(page);
  await step.press("Enter");
  await expect(depth).toHaveValue("18 mm");
});

async function sketchOnTop(page: Page, beforeFinish?: () => Promise<void>) {
  await page.setViewportSize({ width: 1024, height: 720 });
  await sketch(page);
  await choose(page, "Rectangle");
  const depth = page.getByLabel("Depth", { exact: true });
  await depth.fill("18 mm");
  await depth.press("Enter");
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  const steps = page.getByRole("complementary", { name: "Steps" });
  await steps.getByRole("heading", { name: "Bodies" }).click();
  await steps.getByRole("button", { name: "Expand Body 1", exact: true }).press("Enter");
  const face = steps.getByRole("button", { name: "Top face", exact: true });
  await face.press("Enter");
  await expect(face).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  const card = page.getByRole("region", { name: "Sketch on selected face" });
  const use = card.getByRole("button", { name: "Use this face" });
  await expect(use).toBeFocused();
  await expect(page.getByLabel("3D model")).toBeVisible();
  await use.press("Enter");
  const canvas = page.getByRole("img", { name: "Face sketch canvas" });
  await expect(canvas.locator(".cad-editor-sketch-face-outline")).toBeVisible();
  await page.getByLabel("Corner U").fill("5 mm");
  await page.getByLabel("Corner V").fill("5 mm");
  await page.getByLabel("Width").fill("12 mm");
  await page.getByLabel("Height").fill("8 mm");
  await beforeFinish?.();
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  return { steps, depth, canvas };
}

test("a sketch on a selected top face can be reopened and follows a change in the supporting solid", async ({
  page,
}, info) => {
  const { steps, depth, canvas } = await sketchOnTop(page, async () =>
    info.attach("Drawing square to the selected face", { body: await page.screenshot(), contentType: "image/png" }),
  );
  const outlineHeights = () =>
    page
      .locator("viewport-view")
      .evaluate((view: ViewportView) =>
        view.bodies
          .filter(({ geometry }) => geometry.lines)
          .map(({ geometry }) => [...new Set(geometry.points.filter((_, at) => at % 3 === 2))]),
      );
  await expect.poll(outlineHeights).toEqual([[0], [18]]);
  const eye = steps.getByRole("button", { name: /^(Hide|Show) Sketch 2$/ });
  await eye.click();
  await expect.poll(outlineHeights).toEqual([[0]]);
  await eye.press("Enter");
  await expect.poll(outlineHeights).toEqual([[0], [18]]);
  const attached = steps.getByRole("button", { name: "Sketch 2", exact: true });
  await attached.press("Enter");
  await expect(canvas).toBeVisible();
  await expect(page.getByLabel("Width")).toHaveValue("12 mm");
  await page.getByLabel("Width").press("Escape");
  await ready(page);
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 2 · Rectangle" }).press("Enter");
  await depth.fill("4 mm");
  await depth.press("Enter");
  await ready(page);
  await expect(steps.getByRole("button", { name: "Body 2", exact: true })).toBeVisible();

  const heights = () =>
    page
      .locator("viewport-view")
      .evaluate((view: Element & { bodies?: readonly { geometry: { points: Float32Array } }[] }) => {
        const mesh = view.bodies?.[1]?.geometry.points;
        if (!mesh) return undefined;
        let low = Infinity;
        let high = -Infinity;
        for (let at = 2; at < mesh.length; at += 3) {
          const z = mesh[at] ?? 0;
          low = Math.min(low, z);
          high = Math.max(high, z);
        }
        return [low, high];
      });
  await expect.poll(heights).toEqual([18, 22]);
  await steps.getByRole("button", { name: "Extrude 1", exact: true }).press("Enter");
  await depth.fill("24 mm");
  await depth.press("Enter");
  await ready(page);
  await expect.poll(heights).toEqual([24, 28]);
  await expect.poll(outlineHeights).toEqual([[0], [24]]);
});

// Chromium supplies WebGL even on our headless software-rendering runners.
test("the outline is painted over the flat face it shares", { tag: "@chromium" }, async ({ page }) => {
  const { steps } = await sketchOnTop(page);
  const eye = steps.getByRole("button", { name: /^(Hide|Show) Sketch 2$/ });
  await expect(eye).toHaveAccessibleName("Hide Sketch 2");
  const model = page.locator("viewport-view");
  await model.getByRole("button", { name: "Views", exact: true }).click();
  await model.getByRole("button", { name: "Top", exact: true }).click();
  await model.getByRole("button", { name: "Fit", exact: true }).click();
  // Sample the middle of a sketch edge away from the panel and solid edges.
  const clip = await clipAround(page, [11, 5, 18]);
  const pixels = () => page.screenshot({ clip });
  await eye.click();
  await expect(eye).toHaveAccessibleName("Show Sketch 2");
  const hidden = await pixels();
  await eye.press("Enter");
  await expect(eye).toHaveAccessibleName("Hide Sketch 2");
  await expect.poll(pixels).not.toEqual(hidden);
});

test("drag release extrudes a circle once, with no step while dragging", async ({ page }) => {
  await sketch(page, true);
  await choose(page, "Circle");
  const arrow = page.getByRole("button", { name: "Extrusion depth handle" });
  await expect(arrow).toBeVisible();
  const candidateCount = () =>
    page.locator("viewport-view").evaluate((view: Element & { bodies?: readonly unknown[] }) => view.bodies?.length);
  await expect.poll(candidateCount).toBe(1);
  const box = await arrow.boundingBox();
  if (!box) throw new Error("Missing extrusion handle");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 35, { steps: 4 });
  const depth = page.getByLabel("Depth", { exact: true });
  await expect.poll(async () => Number.parseFloat(await depth.inputValue())).toBeGreaterThan(10);
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Extrude 2", exact: true })).toHaveCount(0);
});

test("Cut asks for a body, previews material and keeps that body when the depth is edited or undone", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await sketch(page);
  await choose(page, "Rectangle");
  await page.getByLabel("Depth", { exact: true }).fill("18 mm");
  await page.getByLabel("Depth", { exact: true }).press("Enter");
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByRole("button", { name: "Circle", exact: true }).press("Enter");
  await page.getByLabel("Center X").fill("24");
  await page.getByLabel("Center Y").fill("14");
  await page.getByLabel("Diameter").fill("12");
  await page.getByRole("button", { name: "Place circle" }).press("Enter");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(page.getByRole("button", { name: "Sketch 2", exact: true })).toBeVisible();
  await ready(page);

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 2 · Circle" }).press("Enter");
  const modes = page.getByRole("group", { name: "Extrusion result" });
  await expect(modes.getByRole("button", { name: "New body" })).toHaveAttribute("aria-pressed", "true");
  await modes.getByRole("button", { name: "Cut", exact: true }).press("Enter");
  const target = page.getByRole("region", { name: "Choose the body to cut" }).getByRole("button", { name: "Body 1" });
  await expect(target).toBeFocused();
  const depth = page.getByLabel("Depth", { exact: true });
  await expect(depth).toHaveCount(0);
  await target.press("Enter");
  await expect(depth).toBeFocused();
  const transparentBody = () =>
    page.locator("viewport-view").evaluate(
      (
        view: Element & {
          bodies?: readonly { translucent?: boolean; color?: readonly number[] }[];
        },
      ) => view.bodies?.map(({ translucent, color }) => ({ translucent: !!translucent, red: color?.[0] === 0.95 })),
    );
  await expect.poll(transparentBody).toEqual([
    { translucent: true, red: false },
    { translucent: false, red: true },
  ]);
  await info.attach("Cut preview, small desktop", { body: await page.screenshot(), contentType: "image/png" });
  const step = page.getByRole("button", { name: "Extrude 2", exact: true });
  await expect(step).toHaveCount(0);
  await depth.fill("20 mm");
  await depth.press("Enter");
  await expect(step).toBeVisible();
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
  await step.press("Enter");
  await expect(depth).toHaveValue("20 mm");
  await expect(modes).toHaveCount(0);
  await depth.fill("12 mm");
  await depth.press("Enter");
  await expect(depth).toHaveCount(0);
  await ready(page);
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
  await ready(page);
  await step.press("Enter");
  await expect(depth).toHaveValue("20 mm");
});
