import { expect, type Page, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { framePath } from "../../slicer-toolpath";
import { userSession } from "../session";

const original = "/api/projects/library/fixture/revisions/early/original";
const chooser = (page: Page) => page.locator("projects-choose-file");

test.beforeEach(async ({ page }) => {
  await userSession(page, "fixture");
  await page.route("**/api/projects/library?*", (route) =>
    route.fulfill({ json: { projects: [{ id: "fixture", title: "Layer fixture" }] } }),
  );
  await page.route("**/api/projects/library/fixture/files", (route) =>
    route.fulfill({
      json: {
        files: [
          {
            id: "frame",
            revisions: [
              { id: "early", file_name: "Frame.gcode" },
              { id: "late", file_name: "Frame.gcode" },
            ],
          },
        ],
      },
    }),
  );
});

async function openChooser(page: Page) {
  await page.goto("/workspace/slicer?projects=stand-in");
  await page.getByRole("button", { name: "From Library", exact: true }).click();
}

async function pick(page: Page, revision: 1 | 2 = 1) {
  await chooser(page).getByRole("button", { name: "Layer fixture", exact: true }).click();
  await chooser(page)
    .getByRole("button", { name: `Frame.gcode Revision ${revision}`, exact: true })
    .click();
}

test("an unavailable original does not fall through to any newer save", async ({ page }) => {
  const originals: string[] = [];
  await page.route("**/revisions/*/original", (route) => {
    const path = new URL(route.request().url()).pathname;
    originals.push(path);
    return path === original ? route.fulfill({ status: 404 }) : route.fulfill({ body: framePath(90) });
  });
  await openChooser(page);
  await pick(page);
  await expect(page.getByRole("alert")).toHaveAttribute("data-error", "library-access");
  await expect(page.getByRole("link", { name: "Download" })).toHaveCount(0);
  expect(originals).toEqual([original]);
  expect(page.workers()).toHaveLength(0);
});

for (const [body, reason] of [
  [`${framePath()}G2 X41 Y30 I4 E1`, "toolpath-unsupported"],
  [`${framePath()};\u0000`, "toolpath-invalid"],
  [`;${"x".repeat(65_536)}`, "toolpath-large"],
] as const) {
  test(`${reason} keeps the exact source but draws no partial preview`, async ({ page }) => {
    await page.route(`**${original}`, (route) => route.fulfill({ body }));
    await openChooser(page);
    await pick(page);
    await expect(page.getByRole("alert")).toHaveAttribute("data-error", reason);
    await expect(page.getByRole("link", { name: "Download" })).toHaveAttribute("href", original);
    await expect(page.locator("viewport-view")).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Layer range" })).toHaveCount(0);
  });
}

test("cancelling an in-flight read keeps a late result out of a replacement preview", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route(`**${original}`, async (route) => {
    requested.resolve();
    await release.promise;
    await route.fulfill({ body: framePath() }).catch(() => undefined);
  });
  await page.route("**/revisions/late/original", (route) => route.fulfill({ body: framePath(90) }));
  await openChooser(page);
  await pick(page);
  try {
    await requested.promise;
    await page.getByRole("button", { name: "Back to Library" }).click();
    await pick(page, 2);
    await expect(page.getByText("Layer fixture / Sliced revision 2")).toBeVisible();
  } finally {
    release.resolve();
  }
  expect(await page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies[0]?.geometry.points[3])).toBe(
    90,
  );
  await expect(page.getByRole("button", { name: "Measure", exact: true })).toHaveCount(0);
});

test("no WebGL still allows layer navigation and download, without a print or upload request", async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value(this: HTMLCanvasElement, mode: string, ...options: unknown[]) {
        return mode === "webgl2" ? null : Reflect.apply(original, this, [mode, ...options]);
      },
    });
  });
  const unwanted: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" || /\/api\/(?:printers|slicer|production)\b/.test(request.url()))
      unwanted.push(request.url());
  });
  await page.route(`**${original}`, (route) => route.fulfill({ body: framePath() }));
  await openChooser(page);
  await pick(page);
  await expect(page.locator("viewport-view").getByRole("status")).toHaveText("3D preview is unavailable.");
  await page.getByRole("slider", { name: "Last layer" }).press("Home");
  await expect(page.getByText("Layer 1 of 2 · Z 0.20 mm")).toBeVisible();
  const outer = page.getByRole("checkbox", { name: "Outer wall" });
  await outer.press("Space");
  await expect(outer).not.toBeChecked();
  await page.getByRole("button", { name: "Show all" }).press("Enter");
  await expect(outer).toBeChecked();
  await expect(page.getByRole("slider", { name: "Last layer" })).toHaveValue("1");
  await expect(page.getByRole("link", { name: "Download" })).toHaveAttribute("href", original);
  await page.getByRole("button", { name: "Hide results" }).click();
  await expect(page.getByRole("complementary", { name: "Results" })).toHaveCount(0);
  expect(unwanted).toEqual([]);
});

/** A raster of short moves with alternating purpose and evenly spaced planes. */
function patch(layers: number) {
  const gcode = ["G21", "G90", "M83"];
  for (let layer = 1; layer <= layers; layer++) {
    gcode.push(`G0 X10 Y10 Z${layer / 4}`, layer % 2 ? ";TYPE:Sparse infill" : ";TYPE:Internal solid infill");
    for (let row = 0; row < 20; row++) {
      gcode.push(`G0 Y${10 + 2 * row}`);
      for (let step = 1; step <= 30; step++) {
        const x = 10 + (row % 2 ? 30 - step : step) * 2;
        gcode.push(`G1 X${x} E0.1 F${1800 + (step % 5) * 2400}`);
      }
    }
  }
  return gcode.join("\n");
}

for (const layers of [50, 350]) {
  test(`measure ${layers * 600} deposited lines while opening, orbiting and scrubbing`, async ({ page }, info) => {
    const body = patch(layers);
    await page.route(`**${original}`, (route) => route.fulfill({ body }));
    await openChooser(page);
    const frames = await page.evaluateHandle(() => {
      const gaps: number[] = [];
      const start = performance.now();
      let last = start;
      const tick = (now: number) => {
        gaps.push(now - last);
        last = now;
        if (!document.querySelector("viewport-view canvas")) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return { start, gaps };
    });
    const worker = page.waitForEvent("worker");
    await pick(page);
    expect((await worker).url()).toContain("toolpath.worker");
    const view = page.locator("viewport-view");
    await expect(view.locator("canvas")).toBeVisible({ timeout: 20_000 });
    const open = await frames.evaluate(({ gaps, start }) => ({ readyMs: performance.now() - start, gaps }));
    await page.getByRole("button", { name: "Speed", exact: true }).press("Enter");
    const navigate = await view.evaluate(async (element: ViewportView) => {
      const canvas = element.querySelector("canvas");
      const slider = document.querySelector<HTMLInputElement>('input[aria-label="Last layer"]');
      if (!canvas || !slider) throw new Error("Missing controls");
      const bodies = element.bodies;
      const segments = (travel: boolean) =>
        bodies
          .filter(({ id }) => (id === "path:travel") === travel)
          .reduce((count, { geometry }) => count + geometry.points.length / 6, 0);
      const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
      const gaps: number[] = [];
      let last = await frame();
      const before = element.camera;
      for (let index = 0; index < 12; index++) {
        slider.value = String(index % 2 ? slider.max : 1);
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
        const next = await frame();
        gaps.push(next - last);
        last = next;
      }
      return {
        gaps,
        rotated: before !== element.camera,
        sameGeometry: element.bodies.every(({ geometry }, index) => geometry === bodies[index]?.geometry),
        lines: segments(false),
        travel: segments(true),
      };
    });
    await expect(view.getByRole("status")).toHaveCount(0);
    // Each layer has 20 packed rows. Only the 19 joins after depositing the first row count.
    expect(navigate).toMatchObject({ rotated: true, sameGeometry: true, lines: layers * 600, travel: layers * 19 });
    const evidence = { bytes: Buffer.byteLength(body), open, navigate };
    console.log(
      JSON.stringify({
        bytes: evidence.bytes,
        lines: navigate.lines,
        travel: navigate.travel,
        readyMs: open.readyMs,
        openingFrames: open.gaps.length,
        openingWorstGap: Math.max(...open.gaps),
        navigationGaps: navigate.gaps,
      }),
    );
    await info.attach("preview callback timing", { body: JSON.stringify(evidence), contentType: "application/json" });
  });
}
