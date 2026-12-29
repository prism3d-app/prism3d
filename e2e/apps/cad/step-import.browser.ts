import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import type * as Runtime from "../../../shared/web/src/runtime";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { signIn, unsaved } from "./unsaved";

type Fixture = "assembly" | "inch-block" | "open-surface";
async function file(fixture: Fixture, name: string) {
  const path = new URL(`../../../apps/slicer/web/src/open/__tests__/fixtures/step/${fixture}.step`, import.meta.url);
  return { name, mimeType: "application/step", buffer: await readFile(path) };
}

async function choose(page: Page, source: Awaited<ReturnType<typeof file>>, button = "From this device") {
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: button }).click();
  await (await choosing).setFiles(source);
}

const editor = (page: Page) => page.getByRole("region", { name: "Design", exact: true });
const edit = (page: Page) => page.getByRole("button", { name: "Edit on top" });
const start = (page: Page) => page.getByRole("button", { name: "From this device" });

// Measure the red intersection, not a projected arrow or a cached preview.
const removedZ = (page: Page) =>
  page.locator("viewport-view").evaluate((view: ViewportView) => {
    const points = view.bodies.find(({ color }) => color?.[0] === 0.95)?.geometry.points;
    if (!points?.length) return undefined;
    const z = points.filter((_, index) => index % 3 === 2);
    return [Math.min(...z), Math.max(...z)];
  });

for (const [width, height] of [
  [1140, 960],
  [956, 720],
] as const) {
  test(`the inspected STEP becomes a fixed first step and a standard Library save at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signIn(page, "maker", "/workspace/cad?projects=stand-in");
    await choose(page, await file("assembly", "Sensor assembly.step"));
    await expect(page.locator("[data-step-size]")).toHaveText("50 × 20 × 30 mm");
    await expect(page.locator("[data-step-parts]")).toHaveAttribute("data-step-parts", "2");
    await expect(edit(page)).toBeFocused();
    await expect(editor(page)).toHaveCount(0);
    expect(
      await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]),
    ).toEqual([width, height]);

    await edit(page).press("Enter");
    await expect(editor(page)).toHaveAttribute("aria-busy", "false");
    const steps = page.getByRole("complementary", { name: "Steps" });
    await expect(steps.getByText("Sensor assembly.step", { exact: true })).toBeVisible();
    await expect(steps.getByText("Fixed original", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Save design" });
    await expect(dialog.getByRole("textbox", { name: "Design name" })).toHaveValue("Sensor assembly");
    await dialog.getByRole("button", { name: "Save to project" }).click();
    await expect(page.getByText("Weather station / Revision 1", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save revision" })).toBeDisabled();
  });
}

test("a STEP face cut switches between Depth and Through all without changing its target or side", async ({
  page,
}, info) => {
  await signIn(page, "maker");
  await choose(page, await file("assembly", "Sensor assembly.step"));
  await edit(page).press("Enter");
  await expect(editor(page)).toHaveAttribute("aria-busy", "false");
  const steps = page.getByRole("complementary", { name: "Steps" });
  await steps.getByRole("heading", { name: "Bodies" }).click();
  await steps.getByRole("button", { name: "Expand Block 2", exact: true }).press("Enter");
  await steps.getByRole("button", { name: "Top face", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  const face = page.getByRole("region", { name: "Sketch on selected face" });
  await expect(face.getByText("Top face, Block 2")).toBeVisible();
  await face.getByRole("button", { name: "Use this face" }).press("Enter");
  const sheet = page.getByRole("img", { name: "Face sketch canvas" });
  await expect(sheet.locator(".cad-editor-sketch-face-outline")).toBeVisible();
  await page.getByLabel("Corner U").fill("42 mm");
  await page.getByLabel("Corner V").fill("5 mm");
  await page.getByLabel("Width").fill("6 mm");
  await page.getByLabel("Height").fill("10 mm");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  const sketch = steps.getByRole("button", { name: "Sketch 1", exact: true });
  await expect(sketch).toBeVisible();
  await page.getByRole("button", { name: "Open…" }).click();
  const draft = unsaved(page).getByRole("button", { name: "Open Sensor assembly", exact: true });
  await expect(draft).toBeVisible();
  await page.reload();
  await draft.press("Enter");
  await expect(editor(page)).toHaveAttribute("aria-busy", "false");
  await sketch.press("Enter");
  await expect(sheet).toBeVisible();
  await expect(page.getByLabel("Corner U")).toHaveValue("42 mm");
  await page.getByLabel("Width").press("Escape");
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Rectangle" }).press("Enter");
  const depth = page.getByLabel("Depth", { exact: true });
  await expect(depth).toBeFocused();
  await page.getByRole("button", { name: "Cut", exact: true }).press("Enter");
  const targets = page.getByRole("region", { name: "Choose the body to cut" });
  await targets.getByRole("button", { name: "Block 2", exact: true }).press("Enter");
  const end = page.getByRole("group", { name: "End condition" });
  const through = end.getByRole("button", { name: "Through all" });
  const exact = end.getByRole("button", { name: "Depth" });
  const commit = page.getByRole("button", { name: "Cut through all", exact: true });
  await expect(exact).toHaveAttribute("aria-pressed", "true");
  await depth.fill("8 mm");
  await expect.poll(() => removedZ(page)).toEqual([22, 30]);
  await through.click();
  await expect(through).toHaveAttribute("aria-pressed", "true");
  await expect(depth).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Extrusion depth handle" })).toHaveCount(0);
  await expect.poll(() => removedZ(page)).toEqual([0, 30]);
  const cut = steps.getByRole("button", { name: "Extrude 1", exact: true });
  await expect(cut).toHaveCount(0);
  await info.attach("Through all on a STEP face", { body: await page.screenshot(), contentType: "image/png" });
  await commit.click();
  await expect(cut).toBeVisible();
  await expect(editor(page)).toHaveAttribute("aria-busy", "false");
  await cut.press("Enter");
  await expect(through).toBeFocused();
  await expect.poll(() => removedZ(page)).toEqual([0, 30]);
  await expect(page.getByRole("group", { name: "Extrusion result" })).toHaveCount(0);
  await exact.click();
  await expect(depth).toHaveValue("10 mm");
  await depth.fill("5 mm");
  await expect.poll(() => removedZ(page)).toEqual([25, 30]);
  await depth.press("Enter");
  await expect(depth).toHaveCount(0);
  await expect(editor(page)).toHaveAttribute("aria-busy", "false");
  await cut.press("Enter");
  await expect(depth).toHaveValue("5 mm");
  await through.click();
  await expect(commit).toBeEnabled();
  await through.press("Enter");
  await expect(end).toHaveCount(0);
  await expect(editor(page)).toHaveAttribute("aria-busy", "false");
  await cut.press("Enter");
  await expect(through).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => removedZ(page)).toEqual([0, 30]);
});

test("an inch STEP keeps its declared units and reports physical bounds in millimeters", async ({ page }) => {
  await signIn(page, "maker");
  await choose(page, await file("inch-block", "Gauge.STP"));
  await expect(page.locator("[data-step-units=inch]")).toBeVisible();
  await expect(page.locator("[data-step-size]")).toHaveText("25.4 × 50.8 × 76.2 mm");
  await page.keyboard.press("Escape");
  await expect(start(page)).toBeFocused();
  await expect(unsaved(page)).toHaveCount(0);
});

test("STEP refusal distinguishes damaged files from open surfaces and lets another file be chosen", async ({
  page,
}) => {
  await signIn(page, "maker");
  await choose(page, { name: "Broken.step", mimeType: "application/step", buffer: Buffer.from("not STEP") });
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "damaged");
  await choose(page, await file("open-surface", "Cover.step"), "Choose another file");
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "no-solids");
  await expect(edit(page)).toHaveCount(0);
  await choose(page, await file("assembly", "Sensor assembly.step"), "Choose another file");
  await expect(edit(page)).toBeVisible();
});

test("cancelling a STEP read stops the worker without opening a design or keeping a draft", async ({
  page,
  context,
}) => {
  const requested = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await context.route(/\.wasm$/, async (route) => {
    requested.resolve();
    await finish.promise;
    // The reading worker may already be gone when routing is released.
    await route.abort().catch(() => undefined);
  });
  try {
    await signIn(page, "maker");
    await choose(page, await file("assembly", "Sensor assembly.step"));
    await requested.promise;
    await expect(page.getByRole("progressbar")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(start(page)).toBeFocused();
    await expect.poll(() => page.workers().length).toBe(0);
    await expect(editor(page)).toHaveCount(0);
    await expect(unsaved(page)).toHaveCount(0);
  } finally {
    finish.resolve();
  }
});

test("a verified session change discards an inspected STEP rather than offering it to the new profile", async ({
  page,
}) => {
  await signIn(page, "maker");
  await choose(page, await file("assembly", "Sensor assembly.step"));
  await expect(edit(page)).toBeVisible();
  await page.evaluate(async () => {
    const specifier = "@prism3d/shared/runtime";
    const { runtimeFor }: typeof Runtime = await import(specifier);
    const runtime = runtimeFor(document);
    const access = runtime.session?.access;
    if (!access) throw new Error("No CAD access");
    runtime.setSession({ epoch: 2, access: { ...access, profile: "other-maker" } });
  });
  await expect(start(page)).toBeVisible();
  await expect(edit(page)).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(unsaved(page)).toHaveCount(0);
});
