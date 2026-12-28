import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { Design } from "../../../apps/cad/web/src/design/design";
import { writeDesign } from "../../../apps/cad/web/src/design/document";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import { writePackage } from "../../../apps/cad/web/src/package/package";
import { digestOf } from "../../../shared/web/src/cad/result";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { canCheckPixels } from "../../viewport-support";

const saved: Design = {
  units: "mm",
  parameters: [],
  steps: [{ id: "s_case", type: "future-case", version: 1, name: "Case", madeBy: "person", enabled: true, input: {} }],
  bodies: [{ id: "s_case/1", name: "Case" }],
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
});

for (const profile of [
  { width: 1360, height: 960, colorScheme: "light" },
  { width: 1024, height: 720, colorScheme: "dark" },
] as const) {
  test(`saved geometry reaches the view without starting the kernel at ${profile.width} in ${profile.colorScheme}`, async ({
    page,
    browserName,
  }, info) => {
    await page.setViewportSize(profile);
    await page.emulateMedia({ colorScheme: profile.colorScheme });
    const file = await writePackage({
      design: saved,
      result: {
        design: digestOf(new TextEncoder().encode(writeDesign(saved))),
        bodies: [
          {
            id: "s_case/1",
            mesh: {
              points: new Float32Array([0, 0, 0, 32, 0, 0, 4, 44, 0, 12, 14, 24]),
              triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
            },
          },
        ],
      },
    });
    if (!file) throw new Error("The saved CAD fixture did not pack");
    let kernels = 0;
    page.on("request", (request) => {
      if (request.url().endsWith(".wasm")) kernels += 1;
    });
    await page.goto("/workspace/cad");
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "From this device" }).click();
    await (await picker).setFiles({
      name: "Sensor case.cad",
      mimeType: "application/zip",
      buffer: Buffer.from(await file.arrayBuffer()),
    });
    const model = page.locator("viewport-view");
    const canvas = model.locator("canvas");
    await expect(canvas).toBeVisible();
    await expect(page.getByRole("note")).toContainText("Case");
    await expect
      .poll(() => model.evaluate((view: ViewportView) => view.bodies.map(({ id }) => id)))
      .toEqual(["s_case/1"]);
    await model.getByRole("button", { name: "Fit" }).click();
    const graphics = await canCheckPixels(model, browserName, info);
    await canvas.focus();
    const fitted = graphics ? await canvas.screenshot() : null;
    const angle = await model.evaluate((view: ViewportView) => view.camera.angles);
    await canvas.press("ArrowRight");
    expect(await model.evaluate((view: ViewportView) => view.camera.angles)).not.toEqual(angle);
    if (fitted) expect((await canvas.screenshot()).equals(fitted)).toBe(false);
    await expect(page.getByRole("complementary", { name: "Steps" })).toBeVisible();
    await model.getByRole("button", { name: "Views", exact: true }).click();
    await expect(model.getByRole("group", { name: "Standard views" })).toBeVisible();
    const screenshot = info.outputPath(`cad-${profile.width}-${profile.colorScheme}.png`);
    await page.screenshot({ path: screenshot });
    await info.attach("cad", { path: screenshot, contentType: "image/png" });
    expect(kernels).toBe(0);
  });
}

const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);

test("the real CAD worker replaces the displayed body while the editor stays open", async ({
  page,
  browserName,
}, info) => {
  await page.addInitScript((worker) => {
    // The released editor starts the usual session with test-only feature steps and the real OCCT kernel.
    class WithBlockStep extends Worker {
      constructor(file: string | URL, options?: WorkerOptions) {
        super(String(file).includes("design.worker-") ? worker : file, options);
      }
    }
    window.Worker = WithBlockStep;
  }, served("part.worker.ts"));
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  const editor = page.locator("cad-editor");
  const model = editor.locator("viewport-view");
  const canvas = model.locator("canvas");
  const region = editor.getByRole("region", { name: "Design", exact: true });
  await expect(region).toHaveAttribute("aria-busy", "false");
  const graphics = await canCheckPixels(model, browserName, info);
  const empty = graphics ? await canvas.screenshot() : null;
  await editor.evaluate(async (editor: CadEditor) => {
    await editor.design?.run({ type: "step.add", step: "block", name: "Block", input: { size: "20 mm" } });
  });
  await expect.poll(() => model.evaluate((view: ViewportView) => view.bodies.length)).toBe(1);
  if (empty) await expect.poll(async () => (await canvas.screenshot()).equals(empty)).toBe(false);
  await canvas.press("1");
  await canvas.press("Shift+ArrowRight");
  await model.getByRole("button", { name: "Views", exact: true }).click();
  await expect(model.getByRole("button", { name: "Top · Current" })).toBeVisible();
  await page.keyboard.press("Escape");
  const moved = await model.evaluate((view: ViewportView) => view.camera);
  await editor.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => model.evaluate((view: ViewportView) => view.bodies.length)).toBe(0);
  await editor.getByRole("button", { name: "Redo" }).click();
  await expect.poll(() => model.evaluate((view: ViewportView) => view.bodies.length)).toBe(1);
  expect(await model.evaluate((view: ViewportView) => view.camera)).toEqual(moved);
  await editor.getByRole("button", { name: "Open…" }).click();
  await expect(model).toHaveCount(0);
});
