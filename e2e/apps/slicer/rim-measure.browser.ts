import { expect, test } from "@playwright/test";
import type { Vector } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { userSession } from "../session";

const SIDES = 48;

/** Both rims of a flat washer, beside a rectangle that must not get a diameter. */
function mesh() {
  const ring = (radius: number): Vector[] =>
    Array.from({ length: SIDES }, (_, i) => {
      const theta = (i * 2 * Math.PI) / SIDES;
      return [15 + radius * Math.cos(theta), 15 + radius * Math.sin(theta), 0];
    });
  const outer = ring(12);
  const inner = ring(6);
  const triangles: readonly Vector[][] = Array.from({ length: SIDES }, (_, i) => {
    const j = (i + 1) % SIDES;
    const a = outer[i];
    const b = outer[j];
    const c = inner[i];
    const d = inner[j];
    if (!a || !b || !c || !d) throw new Error("Fixture rim is incomplete");
    return [
      [a, b, c],
      [b, d, c],
    ];
  }).flat();
  const flat: readonly Vector[][] = [
    [
      [40, 8, 0],
      [62, 8, 0],
      [62, 20, 0],
    ],
    [
      [40, 8, 0],
      [62, 20, 0],
      [40, 20, 0],
    ],
  ];
  const facets = [...triangles, ...flat].map(
    (points) =>
      `facet normal 0 0 1\nouter loop\n${points.map((point) => `vertex ${point.join(" ")}`).join("\n")}\nendloop\nendfacet`,
  );
  return Buffer.from(`solid plate\n${facets.join("\n")}\nendsolid plate`);
}

for (const [width, height] of [
  [1360, 960],
  [1024, 720],
] as const) {
  test(`measures and copies only a complete circular rim at ${width}`, async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height });
    await userSession(page);
    await page.goto("/workspace/slicer");
    await page.getByLabel("Device file").setInputFiles({ name: "Washer.stl", mimeType: "model/stl", buffer: mesh() });
    const view = page.locator("viewport-view");
    const toggle = view.getByRole("button", { name: "Measure", exact: true });
    await expect(toggle).toBeEnabled();
    await view.getByRole("button", { name: "Views", exact: true }).click();
    await view.getByRole("button", { name: "Top", exact: true }).click();
    await view.getByRole("button", { name: "Fit", exact: true }).click();
    const body = await view.evaluateHandle((element: ViewportView) => element.bodies[0]);
    await toggle.click();
    await view.getByRole("combobox", { name: "Measure pick type" }).selectOption("rim");
    const card = view.getByRole("region", { name: "Measure" });
    const click = async (point: Vector) => {
      const at = await view.evaluate((element: ViewportView, point) => {
        const canvas = element.querySelector("canvas");
        const sight = element.sight;
        if (!canvas || !sight) throw new Error("Missing the plate view");
        const [x, y] = sight.place(point);
        const { left, top } = canvas.getBoundingClientRect();
        if (document.elementFromPoint(left + x, top + y) !== canvas) throw new Error("The click misses the canvas");
        return { x: left + x, y: top + y };
      }, point);
      await page.mouse.click(at.x, at.y);
    };

    await click([21.5, 15, 0]);
    await expect(card.getByText("12.00 mm", { exact: true })).toBeVisible();
    await expect(card.getByText(/Approximate/)).toBeVisible();
    const segmentCount = () =>
      view.evaluate((element: ViewportView) => (element.marks.strokes[0]?.points.length ?? 0) / 6);
    await expect.poll(segmentCount).toBe(SIDES);
    await info.attach("Circular rim diameter", { body: await page.screenshot(), contentType: "image/png" });
    await card.getByRole("button", { name: "Copy diameter" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("12.00 mm");

    await click([26.5, 15, 0]);
    await expect(card.getByText("24.00 mm", { exact: true })).toBeVisible();
    await click([52, 8.5, 0]);
    await expect(card.getByText(/Diameter unavailable/)).toBeVisible();
    await expect(card.getByRole("button", { name: "Copy diameter" })).toHaveCount(0);
    await expect.poll(segmentCount).toBe(0);
    expect(await view.evaluate((element: ViewportView, original) => element.bodies[0] === original, body)).toBe(true);
  });
}
