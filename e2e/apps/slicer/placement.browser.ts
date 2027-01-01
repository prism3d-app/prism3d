import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

function triangle(name: string, x: number, y: number) {
  return {
    name,
    mimeType: "model/stl",
    buffer: Buffer.from(
      `solid Part\nfacet normal 0 0 1\nouter loop\nvertex ${x} ${y} 0\nvertex ${x + 8} ${y} 0\nvertex ${x} ${y + 6} 0\nendloop\nendfacet\nendsolid`,
    ),
  };
}

test("move, rotate and scale a group containing a locked part", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(triangle("Bracket.stl", 0, 0));
  const tools = page.getByRole("group", { name: "Part placement" });
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(tools.getByRole("button", { name: "Move" })).toBeEnabled();
  await page.getByRole("button", { name: "Add part", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Add part" })
    .getByLabel("Part file")
    .setInputFiles(triangle("Spacer.stl", 20, 20));
  const first = page.getByRole("button", { name: "Select Bracket.stl" });
  const second = page.getByRole("button", { name: "Select Spacer.stl" });
  await expect(second).toBeEnabled();
  const actions = page.getByRole("button", { name: "Actions for Bracket.stl" });
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: "Lock", exact: true }).press("Enter");
  await expect(first).toHaveAccessibleDescription("Locked");
  await expect(second).not.toHaveAccessibleDescription("Locked");

  const viewport = page.locator("viewport-view");
  const canvas = viewport.locator("canvas");
  const point = await viewport.evaluate((view: ViewportView) => {
    const at = view.sight?.place([2, 2, 0]);
    if (!at) throw new Error("No viewport projection");
    return { x: at[0], y: at[1] };
  });
  await canvas.click({ position: point });
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await second.click({ modifiers: ["Shift"] });
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await tools.getByRole("button", { name: "Move" }).press("Enter");

  const placements = () =>
    viewport.evaluate((view: ViewportView) =>
      view.bodies.filter(({ geometry }) => !geometry.lines).map(({ transform }) => transform?.[3] ?? [0, 0, 0]),
    );
  await canvas.press("ArrowRight");
  await expect.poll(placements).toEqual([
    [1, 0, 0],
    [1, 0, 0],
  ]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(placements).toEqual([
    [0, 0, 0],
    [0, 0, 0],
  ]);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect.poll(placements).toEqual([
    [1, 0, 0],
    [1, 0, 0],
  ]);
  await tools.getByRole("button", { name: "Rotate", exact: true }).press("Enter");
  const angle = page.getByRole("spinbutton", { name: "Z rotation (degrees)" });
  await angle.fill("90");
  await angle.press("Enter");
  await expect.poll(placements).toEqual([
    [28, -1, 0],
    [28, -1, 0],
  ]);
  await page
    .getByRole("region", { name: "Rotate · 2 parts" })
    .getByRole("button", { name: "Reset", exact: true })
    .click();
  await expect.poll(placements).toEqual([
    [1, 0, 0],
    [1, 0, 0],
  ]);
  await tools.getByRole("button", { name: "Scale", exact: true }).press("Enter");
  const factor = page.getByRole("spinbutton", { name: "X scale (percent)" });
  await factor.fill("200");
  await factor.press("Enter");
  await expect
    .poll(() =>
      viewport.evaluate((view: ViewportView) =>
        view.bodies.filter(({ geometry }) => !geometry.lines).map(({ transform }) => transform?.[0]),
      ),
    )
    .toEqual([
      [2, 0, 0],
      [2, 0, 0],
    ]);
  await expect(first).toHaveAccessibleDescription("Locked");
});

test("a move handle previews on drag, Escape cancels, and release makes one undo entry", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(triangle("Bracket.stl", 0, 0));
  const move = page.getByRole("group", { name: "Part placement" }).getByRole("button", { name: "Move" });
  await move.click();
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await expect(page.getByRole("button", { name: "Select Bracket.stl" })).toHaveAttribute("aria-pressed", "true");
  const handle = page.locator('[data-placement-axis="x"] .slicer-page-placement-handle');
  const start = () =>
    handle.evaluate((path: SVGGeometryElement) => {
      const matrix = path.getScreenCTM();
      if (!matrix) throw new Error("No handle projection");
      const a = path.getPointAtLength(29).matrixTransform(matrix);
      const b = path.getPointAtLength(49).matrixTransform(matrix);
      return { x: a.x, y: a.y, dx: b.x - a.x, dy: b.y - a.y };
    });
  const current = () =>
    page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies[0]?.transform?.[3][0] ?? 0);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const drag = async () => {
    const { x, y, dx, dy } = await start();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await expect.poll(current).toBeGreaterThan(0);
  };
  const canvas = page.locator("viewport-view canvas");
  await canvas.focus();
  const beforeResize = await start();
  const viewSize = page.viewportSize();
  if (!viewSize) throw new Error("Expected a fixed browser viewport");
  await page.setViewportSize({ width: viewSize.width - 120, height: viewSize.height });
  await expect.poll(async () => (await start()).x).toBeCloseTo(beforeResize.x - 60, 0);
  await drag();
  await expect(undo).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(current).toBe(0);
  await expect(undo).toBeDisabled();
  const position = page.getByRole("spinbutton", { name: "X position (millimetres)" });
  await position.fill("99");
  await drag();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(position).toHaveValue("4");
  await expect.poll(current).toBe(0);
  await expect(undo).toBeDisabled();
  await drag();
  await page.mouse.up();
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect.poll(current).toBe(0);
  await expect(undo).toBeDisabled();
});

test("scale shows millimetre dimensions and discards a canceled typed edit", async ({ page }, info) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles(triangle("Bracket.stl", 0, 0));
  await page.getByRole("button", { name: "Plates & parts" }).click();
  await page.getByRole("button", { name: "Select Bracket.stl" }).click();
  const scale = page.getByRole("group", { name: "Part placement" }).getByRole("button", { name: "Scale" });
  await scale.press("Enter");
  const factor = page.getByRole("spinbutton", { name: "X scale (percent)" });
  await factor.fill("200");
  await factor.press("Escape");
  await expect(factor).toHaveValue("100");
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await page.getByRole("checkbox", { name: "Uniform scale" }).uncheck();
  await factor.fill("200");
  await factor.press("Enter");
  const dimensions = page.getByRole("group", { name: "Resulting dimensions in millimetres" });
  expect((await dimensions.locator("dd").allTextContents()).map((value) => Number.parseFloat(value))).toEqual([
    16, 6, 0,
  ]);
  await expect(page.getByRole("spinbutton", { name: "Y scale (percent)" })).toHaveValue("100");
  await expect
    .poll(() => page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies[0]?.transform?.[0]))
    .toEqual([2, 0, 0]);
  const card = await page.getByRole("region", { name: "Scale · Bracket.stl" }).boundingBox();
  const workspace = await page.locator(".slicer-page-workspace").boundingBox();
  if (!card || !workspace) throw new Error("Inspector is not mounted in the plate workspace");
  expect(workspace.x + workspace.width - (card.x + card.width)).toBeLessThan(16);
  const screenshot = info.outputPath("scale-inspector.png");
  await page.screenshot({ path: screenshot });
  await info.attach("scale-inspector", { path: screenshot, contentType: "image/png" });
  await page.getByRole("button", { name: "Done", exact: true }).press("Enter");
  await expect(scale).toBeFocused();
});
