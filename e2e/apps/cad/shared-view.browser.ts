import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bodyId, type Transform } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { canCheckPixels } from "../../viewport-support";
import type * as Timing from "./viewport-timings";

const surface = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => surface(page).locator("canvas");

async function open(page: Page) {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await expect(canvas(page)).toBeVisible();
}

const placed: Transform = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [20, 0, 0],
];

test("the published viewport keeps its camera through show, hide, highlight and replacement", async ({
  page,
  browserName,
}, info) => {
  await open(page);
  const graphics = await canCheckPixels(surface(page), browserName, info);
  // The panel lies over the canvas and is in its picture, so it has to be back after it faded.
  const image = async () => {
    await expect(page.locator("cad-editor")).not.toHaveAttribute("data-moving");
    await expect(page.getByRole("complementary", { name: "Steps" })).toHaveCSS("opacity", "1");
    return graphics ? canvas(page).screenshot() : null;
  };
  const empty = await image();
  await surface(page).evaluate(
    (view: ViewportView, { left, right, placed }) => {
      const geometry = {
        points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 18, 0, 0, 0, 9]),
        triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
      };
      view.insets = { left: 180, right: 36, bottom: 48 };
      view.bodies = [
        { id: left, geometry },
        { id: right, geometry, transform: placed },
      ];
    },
    { left: bodyId("left"), right: bodyId("right"), placed },
  );
  await surface(page).getByRole("button", { name: "Fit" }).click();
  if (empty) await expect.poll(async () => (await image())?.equals(empty)).toBe(false);
  const initial = await image();
  const beforeDrag = await surface(page).evaluate((view: ViewportView) => view.camera);
  const box = await canvas(page).boundingBox();
  if (!box) throw new Error("Missing canvas bounds");
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.4);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(box.x + box.width * 0.8 + 32, box.y + box.height * 0.4 + 12, { steps: 3 });
  await page.mouse.up({ button: "middle" });
  const panned = await surface(page).evaluate((view: ViewportView) => view.camera);
  expect(panned.angles).toEqual(beforeDrag.angles);
  expect(panned.target).not.toEqual(beforeDrag.target);
  await page.mouse.wheel(0, -100);
  await expect
    .poll(() => surface(page).evaluate((view: ViewportView) => view.camera.scale))
    .toBeGreaterThan(panned.scale);
  await canvas(page).press("ArrowRight");
  const turned = await image();
  if (turned && initial) expect(turned.equals(initial)).toBe(false);
  await surface(page).evaluate((view: ViewportView) => {
    view.bodies = view.bodies.map((body, i) => ({ ...body, visible: i === 1, highlighted: i === 1 }));
  });
  const marked = await image();
  if (marked && turned) expect(marked.equals(turned)).toBe(false);
  const beforeReplacement = await surface(page).evaluate((view: ViewportView) => view.camera);
  await surface(page).evaluate((view: ViewportView) => {
    view.bodies = view.bodies.map((body, i) =>
      i === 1
        ? {
            ...body,
            geometry: { ...body.geometry, points: body.geometry.points.map((point) => point * 1.4) },
          }
        : body,
    );
  });
  if (marked) expect((await image())?.equals(marked)).toBe(false);
  expect(await surface(page).evaluate((view: ViewportView) => view.camera)).toEqual(beforeReplacement);
  await surface(page).evaluate((view: ViewportView) => {
    const original = view.bodies[0]?.geometry;
    if (!original) throw new Error("Missing original geometry");
    view.bodies = view.bodies.map((body) => ({ ...body, geometry: original, visible: true, highlighted: false }));
  });
  if (turned) expect((await image())?.equals(turned)).toBe(true);
  await canvas(page).press("v");
  await expect(surface(page).getByRole("group", { name: "Standard views" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(surface(page).getByRole("group", { name: "Standard views" })).toHaveCount(0);
  await expect(surface(page).getByRole("button", { name: "Views", exact: true })).toBeFocused();
});

test("a missing renderer leaves the CAD editor usable", async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value(this: HTMLCanvasElement, kind: string, ...options: unknown[]) {
        return kind === "webgl2" ? null : Reflect.apply(getContext, this, [kind, ...options]);
      },
    });
  });
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(surface(page).getByRole("status")).toContainText("3D preview is unavailable");
  await page.getByRole("button", { name: "Hide steps" }).click();
  await expect(page.getByRole("complementary", { name: "Steps" })).toHaveCount(0);
  await page.getByRole("button", { name: "Open…" }).click();
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
});

test("leaving CAD releases its canvas even though the design stays open", async ({ page }) => {
  await open(page);
  const departed = await canvas(page).elementHandle();
  await page.evaluate(() => window.isolatedVisit.leave());
  await expect(surface(page)).toHaveCount(0);
  expect(await departed.evaluate((canvas) => canvas.isConnected)).toBe(false);
  await page.evaluate(() => window.isolatedVisit.open());
  await expect(canvas(page)).toBeVisible();
  await expect(page.getByText("Untitled design", { exact: true })).toBeVisible();
});

const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);

for (const rings of [280, 768]) {
  test(`a ${rings * 512}-triangle mesh turns during a blocked producer`, async ({
    page,
    browser,
    browserName,
  }, info) => {
    await open(page);
    test.skip(
      !(await canCheckPixels(surface(page), browserName, info)),
      "No performance result: an independent canvas cannot open WebGL2.",
    );
    const summary = await surface(page).evaluate(
      async (view: ViewportView, { workerUrl, timingUrl, id, rings }) => {
        const { measure }: typeof Timing = await import(timingUrl);
        const worker = new Worker(workerUrl, { type: "module" });
        try {
          return await measure(view, worker, id, rings);
        } finally {
          worker.terminate();
        }
      },
      {
        workerUrl: served("viewport-mesh.worker.ts"),
        timingUrl: served("viewport-timings.ts"),
        id: bodyId("shell"),
        rings,
      },
    );
    expect(summary.triangles).toBe(rings * 512);
    expect(summary.turnedWhileBuilding).toBe(true);
    await canvas(page).focus();
    const rendered = await canvas(page).screenshot();
    await canvas(page).press("ArrowUp");
    expect((await canvas(page).screenshot()).equals(rendered)).toBe(false);
    const result = { ...summary, browser: browser.version() };
    console.log(JSON.stringify(result));
    await info.attach("viewport-draw-timings", { body: JSON.stringify(result), contentType: "application/json" });
  });
}
