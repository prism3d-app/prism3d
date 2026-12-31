import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { expect, type Locator, type Page, type Route, type TestInfo } from "@playwright/test";
import { manualFilamentPath } from "../apps/slicer/web/src/toolpath/__tests__/manual-filament-fixture";
import type { ViewportView } from "../shared/web/src/viewport/surface";
import { download, importClip, originalLink } from "./projects-owner-files";

const title = "Layer preview fixture";
const name = "Frame.gcode";

/** Check the installed user's file picker, exact local geometry, and return inside either shell. */
export async function previewFromDevice(page: Page, tablet: boolean) {
  const device = page.getByRole("button", { name: "From this device", exact: true });
  await expect(device).toBeVisible();
  const unexpected: string[] = [];
  const inspect = (request: { method(): string; url(): string }) => {
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.pathname.startsWith("/api/")) unexpected.push(url.pathname);
  };
  page.on("request", inspect);
  try {
    const opening = page.waitForEvent("filechooser");
    await device.click();
    await (await opening).setFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(framePath()) });
    const replace = page.getByRole("button", { name: "Open…", exact: true });
    await expect(replace).toBeFocused();
    const preview = page.getByRole("region", { name: "Toolpath preview" });
    const results = page.getByRole("complementary", { name: "Results" });
    await expect(preview.getByRole("button", { name: "Filament", exact: true })).toHaveCount(0);
    await expect(preview.getByRole("button", { name: "Speed", exact: true })).toHaveCount(0);
    if (tablet) {
      await expect(results).toHaveCount(0);
      await page.getByRole("button", { name: "Results", exact: true }).press("Enter");
    }
    await expect(results.getByRole("checkbox", { name: "Outer wall" })).toBeInViewport();
    const slider = preview.getByRole("slider", { name: "Last layer" });
    await slider.press("Home");
    await expect(slider).toHaveValue("1");
    const view = preview.locator("viewport-view");
    await expect(view.locator("canvas")).toBeVisible();
    expect(await view.evaluate((element: ViewportView) => element.bodies[0]?.geometry.points[3])).toBe(40);
    await expect(page.getByRole("button", { name: /Back to Library|Slice|Print now|Save/ })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Download/ })).toHaveCount(0);
    await replace.press("Enter");
    await expect(device).toBeFocused();
    await expect(preview).toHaveCount(0);
    expect(unexpected).toEqual([]);
  } finally {
    page.off("request", inspect);
  }
}

// An original two-layer fixture with no feed for the first deposit. The separate, purple upper stroke is visible from above.
export function framePath(right = 40) {
  return `G21
G90
M83
G0 X10 Y10 Z0.2
;TYPE:Outer wall
G1 X${right} E1
G1 Y40 E1 F1800
G1 X10 E1
G1 Y10 E1
G0 Z0.4
G0 X15 Y25
;FEATURE: Top surface
G1 X${right - 5} E1
G0 X15 Y28
G1 X${right - 5} E1
`;
}

async function savePath(page: Page, project: string, parent?: string) {
  const response = await page.request.post(`/api/projects/library/${project}/files`, {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: {
      save_id: randomUUID(),
      ...(parent && { parent_revision_id: parent }),
      file: { name, mimeType: "application/octet-stream", buffer: Buffer.from(framePath(parent ? 90 : 40)) },
    },
  });
  expect(response.status()).toBe(201);
  const { revision_id: revision } = await response.json();
  if (typeof revision !== "string") throw new Error("Expected the newly saved revision ID");
  return revision;
}

async function chooseEarlier(page: Page) {
  await page.getByRole("button", { name: "From Library", exact: true }).click();
  const chooser = page.locator("projects-choose-file");
  await chooser.getByRole("button", { name: title, exact: true }).click();
  await chooser.getByRole("button", { name: /Frame\.gcode Sliced file · Revision 1 · Preview only/ }).click();
}

export async function pathColors(canvas: Locator) {
  await canvas.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  const screenshot = await canvas.screenshot();
  return canvas.page().evaluate(async (encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (symbol) => symbol.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
    if (!context) throw new Error("Cannot inspect the canvas screenshot");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const channel = (offset: number) => data[offset] ?? 0;
    // A one-pixel filament line can land between rows and be blended with the dark stage.
    const isBlue = (r: number, g: number, b: number) => r < 65 && g > r + 18 && b > g + 17;
    const isOrange = (r: number, g: number, b: number) => r > 140 && r > g + 30 && g > b + 25;
    const isPurple = (r: number, g: number, b: number) => b > 140 && b > g + 30 && r > g + 20;
    // Test the hue as well as the intensity: a half-covered gold pixel on the dark stage is not bright yellow.
    const isGold = (r: number, g: number, b: number) => r > 90 && r > g + 5 && r - g < (g - b) * 0.6 && g > b + 24;
    let orange = 0;
    let purple = 0;
    let blue = 0;
    let gold = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = channel(i);
      const g = channel(i + 1);
      const b = channel(i + 2);
      orange += Number(isOrange(r, g, b));
      purple += Number(isPurple(r, g, b));
      blue += Number(isBlue(r, g, b));
      gold += Number(isGold(r, g, b));
    }
    return { orange, purple, blue, gold };
  }, screenshot.toString("base64"));
}

async function inspectFilamentPixels(canvas: Locator, results: Locator, info: TestInfo) {
  const capture = info.outputPath("slicer-filament-toolpath.png");
  await canvas.page().screenshot({ path: capture });
  await info.attach("Filament-colored device G-code", { path: capture, contentType: "image/png" });
  await results.getByRole("checkbox", { name: "Travel", exact: true }).press("Space");
  const colored = await pathColors(canvas);
  await results.getByRole("checkbox", { name: "Outer wall" }).press("Space");
  const hidden = await pathColors(canvas);
  expect(colored.orange).toBeGreaterThan(hidden.orange + 10);
  expect(colored.blue).toBeGreaterThan(hidden.blue + 10);
}

/** Check the actual device picker, worker and shared viewport in either installed shell. */
export async function previewDeviceFilaments(page: Page, info: TestInfo) {
  const opening = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device", exact: true }).click();
  await (await opening).setFiles({
    name: "Two filaments.gcode",
    mimeType: "text/plain",
    buffer: Buffer.from(manualFilamentPath),
  });
  const preview = page.getByRole("region", { name: "Toolpath preview" });
  const view = preview.locator("viewport-view");
  const canvas = view.locator("canvas");
  const colors = preview.getByRole("group", { name: "Color by" });
  const lineType = colors.getByRole("button", { name: "Line type" });
  const filament = colors.getByRole("button", { name: "Filament" });
  const results = preview.getByRole("complementary", { name: "Results" });
  await expect(lineType).toHaveAttribute("aria-pressed", "true");
  if (!(await results.count())) await preview.getByRole("button", { name: "Results", exact: true }).press("Enter");
  const first = preview.getByRole("slider", { name: "First layer" });
  const last = preview.getByRole("slider", { name: "Last layer" });
  const move = preview.getByRole("slider", { name: "Deposited move" });
  const top = results.getByRole("checkbox", { name: "Top surface" });
  await first.press("End");
  await move.press("Home");
  await top.press("Space");
  await canvas.press("1");
  await view.getByRole("button", { name: "Fit", exact: true }).click();
  const before = await view.evaluateHandle((element: ViewportView) => ({
    element,
    camera: element.camera,
    bodies: element.bodies,
  }));
  await filament.press("Space");
  await expect(filament).toBeFocused();
  await expect(filament).toHaveAttribute("aria-pressed", "true");
  await expect(results.getByRole("group", { name: "Filament" }).getByRole("listitem")).toHaveCount(2);
  await expect(first).toHaveValue("2");
  await expect(last).toHaveValue("2");
  await expect(move).toHaveValue("1");
  await expect(top).not.toBeChecked();
  expect(await drawRanges(view)).toEqual([
    [1, 1],
    [1, 2],
    [1, 1],
    [1, 1],
  ]);
  expect(
    await before.evaluate(
      ({ element, camera, bodies }) =>
        element.camera === camera &&
        element.bodies.every(({ geometry }, index) => geometry === bodies[index]?.geometry),
    ),
  ).toBe(true);
  await before.dispose();
  await move.press("End");
  expect(await drawRanges(view)).toEqual([
    [1, 2],
    [1, 2],
    [1, 1],
    [1, 2],
  ]);
  await inspectFilamentPixels(canvas, results, info);
  await lineType.press("Enter");
  await expect(lineType).toHaveAttribute("aria-pressed", "true");
  await expect(results.getByRole("group", { name: "Filament" })).toHaveCount(0);
  await expect(move).toHaveValue("3");
  await expect(top).not.toBeChecked();
}

async function inspectLineFilters(page: Page, canvas: Locator) {
  const outer = page.getByRole("checkbox", { name: "Outer wall" });
  await expect(outer).toBeInViewport();
  await expect(outer).toBeChecked();
  await outer.press("Space");
  await expect(outer).not.toBeChecked();
  const filtered = await pathColors(canvas);
  // The compass overlaps the canvas, so measure the same camera with no toolpath drawn.
  const top = page.getByRole("checkbox", { name: "Top surface" });
  await top.press("Space");
  await expect(top).not.toBeChecked();
  const background = await pathColors(canvas);
  expect(filtered.orange).toBe(background.orange);
  expect(filtered.purple).toBeGreaterThan(background.purple + 10);
  await page.getByRole("button", { name: "Show all" }).press("Enter");
  await expect(outer).toBeChecked();
  await expect(top).toBeChecked();
  expect((await pathColors(canvas)).orange).toBeGreaterThan(background.orange + 30);
}

async function inspectPath(page: Page, revisionHref: string, info: TestInfo) {
  const view = page.locator("slicer-page viewport-view");
  const canvas = view.locator("canvas");
  const slider = page.getByRole("slider", { name: "Last layer" });
  await expect(page.getByRole("link", { name: "Download", exact: true })).toHaveAttribute("href", revisionHref);
  await expect(page.getByRole("heading", { name: "Preview only", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Plates and parts" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Slice|Print now/ })).toHaveCount(0);
  await expect(slider).toHaveAttribute("aria-valuetext", "Layer 2 of 2, Z 0.40 mm");
  await expect(canvas).toBeVisible();
  expect(await view.evaluate((element: ViewportView) => element.bodies[0]?.geometry.points[3])).toBe(40);
  await canvas.press("1");
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  const camera = await view.evaluate((element: ViewportView) => element.camera);
  await inspectMoves(page, view);
  const all = await pathColors(canvas);
  expect(all.orange).toBeGreaterThan(30);
  expect(all.purple).toBeGreaterThan(10);
  await inspectLineFilters(page, canvas);
  await inspectRange(page, view, canvas);
  const capture = info.outputPath("slicer-saved-toolpath.png");
  await page.screenshot({ path: capture });
  await info.attach("Saved G-code in Slicer", { path: capture, contentType: "image/png" });
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "Layer 1 of 2, Z 0.20 mm");
  expect(await drawRanges(view)).toEqual([
    [0, 4],
    [0, 0],
    [0, 0],
  ]);
  expect(await view.evaluate((element: ViewportView) => element.camera)).toEqual(camera);
  const lower = await pathColors(canvas);
  expect(lower.orange).toBeGreaterThan(30);
  expect(lower.purple).toBe(0);
  await canvas.press("ArrowRight");
  await expect(slider).toHaveValue("1");
}

function drawRanges(view: Locator) {
  return view.evaluate((element: ViewportView) => element.bodies.map(({ lineRange }) => lineRange));
}

async function inspectRange(page: Page, view: Locator, canvas: Locator) {
  const first = page.getByRole("slider", { name: "First layer" });
  const last = page.getByRole("slider", { name: "Last layer" });
  const full = await pathColors(canvas);
  await first.press("End");
  await expect(first).toHaveValue("2");
  await last.press("Home");
  await expect(last).toHaveValue("2");
  expect(await drawRanges(view)).toEqual([
    [4, 4],
    [0, 2],
    [0, 1],
  ]);
  const upper = await pathColors(canvas);
  expect(full.orange).toBeGreaterThan(upper.orange + 30);
  expect(upper.purple).toBeGreaterThan(10);
  // Click the lower handle's part of the shared track to restore the first layer.
  const track = await first.boundingBox();
  if (!track) throw new Error("Missing lower layer control");
  await page.mouse.click(track.x + track.width / 2, track.y + track.height - 1);
  await expect(first).toHaveValue("1");
}

async function inspectMoves(page: Page, view: Locator) {
  const move = page.getByRole("slider", { name: "Deposited move" });
  const travel = page.getByRole("checkbox", { name: "Travel", exact: true });
  const counts = async () => (await drawRanges(view)).map((range) => range?.[1]);
  await expect(move).toBeInViewport();
  const controls = await page.getByRole("group", { name: "Camera controls" }).boundingBox();
  const slider = await move.boundingBox();
  if (!controls || !slider) throw new Error("Missing move or camera controls");
  expect(slider.y + slider.height).toBeLessThanOrEqual(controls.y);
  await expect(move).toHaveValue("2");
  await expect(travel).toBeChecked();
  expect(await counts()).toEqual([4, 2, 1]);
  await move.press("Home");
  await expect(move).toHaveValue("1");
  expect(await counts()).toEqual([4, 1, 0]);
  await travel.press("Space");
  await expect(travel).not.toBeChecked();
  await move.press("End");
  await expect(move).toHaveValue("2");
  expect(await counts()).toEqual([4, 2, 0]);
  await page.getByRole("button", { name: "Show all" }).press("Enter");
  await expect(travel).toBeChecked();
  expect(await counts()).toEqual([4, 2, 1]);
}

/** Uses the released Projects chooser and original read endpoint, saving a new sibling while the GET waits. */
export async function previewEarlierToolpath(page: Page, info: TestInfo, dark: boolean) {
  await page.setViewportSize(dark ? { width: 1024, height: 720 } : { width: 1360, height: 960 });
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await importClip(page, "fixture.3mf", title);
  const { project } = await originalLink(page);
  const revision = await savePath(page, project);
  const href = `/api/projects/library/${project}/revisions/${revision}/original`;
  const release = Promise.withResolvers<void>();
  const reading = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/original"));
  const hold = async (route: Route) => {
    await release.promise;
    await route.continue();
  };
  await page.route(href, hold);
  try {
    await page.goto("/workspace/slicer");
    await chooseEarlier(page);
    expect(new URL((await reading).url()).pathname).toBe(href);
    await expect(page.getByRole("progressbar", { name: "Opening preview" })).toBeVisible();
    expect(await savePath(page, project, revision)).not.toBe(revision);
  } finally {
    release.resolve();
  }
  await expect(page.getByText(`${title} / Sliced revision 1`)).toBeVisible();
  await page.unroute(href, hold);
  await inspectPath(page, href, info);
  const original = await download(page, "Download");
  expect(original.suggestedFilename()).toBe(name);
  expect(await buffer(await original.createReadStream())).toEqual(Buffer.from(framePath()));
}
