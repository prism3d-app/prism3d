import { execFileSync } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import type { ViewportView } from "../../../../shared/web/src/viewport/surface";
import { stockOrcaModels, stockOrcaTwoPlates } from "../../../slicer-orca-model";
import { knurls } from "./knurls";
import { openOffline, offline as test } from "./offline";
import { refuseGrowth } from "./pressure";

const [box] = stockOrcaModels();
if (!box) throw new Error("Missing stock STL");
const fine = process.env["PRISM3D_ORCA_FINE"] === "1";
const layers = fine ? 28 : 15;

function record(event: string, values: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, fine, ...values, ...memory() }));
}

// Whole disposable browser cgroup (including the Playwright server). The
// high-water mark belongs to the container, not the last job or JS heap.
function memory() {
  const container = `${process.env["COMPOSE_PROJECT_NAME"]}-chromium-1`;
  const files = ["/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory.peak"];
  const text = execFileSync("docker", ["exec", container, "cat", ...files], { encoding: "utf8", timeout: 10_000 });
  const [currentBytes, peakBytes] = text.trim().split("\n").map(Number);
  if (!currentBytes || !peakBytes) throw new Error("Expected cgroup v2 browser memory counters");
  return { currentBytes, peakBytes };
}

async function open(page: Page, isolated = false) {
  await openOffline(page, isolated);
  const environment = await page.evaluate(() => ({
    loadMs: performance.getEntriesByType("navigation")[0]?.duration,
    isolated: crossOriginIsolated,
    shared: typeof SharedArrayBuffer !== "undefined",
    // A memory section containing one zero-page i64 memory, not a slicer.
    memory64: WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0])),
  }));
  record("page", { version: page.context().browser()?.version(), ...environment });
  expect(environment.isolated).toBe(isolated);
  await expect(page.locator("#slice")).toBeDisabled();
  await expect(page.locator("a[download]")).not.toHaveAttribute("href");
}

async function select(page: Page, number = 1) {
  const plate = await page.evaluate((index) => window.selectPlate(index), number);
  await expect(page.locator("#slice")).toBeEnabled();
  const check = await page.evaluate(() => {
    const start = performance.getEntriesByName("checking").at(-1);
    const end = performance.getEntriesByName("checked").at(-1);
    if (!start || !(end instanceof PerformanceMark)) throw new Error("Missing mesh check");
    return { checkMs: end.startTime - start.startTime, meshBytes: end.detail };
  });
  record("plate", { number, ...plate, ...check });
  await expect(page.locator("body > viewport-view canvas")).toBeVisible();
  await expect(page.locator("slicer-page viewport-view")).toHaveCount(0);
  await expect(page.locator("a[download]")).not.toHaveAttribute("href");
  return plate;
}

// Browser times, excluding driver waits. End after a paint opportunity;
// include the first and last frame gap even if the main thread stalls.
async function measure(page: Page) {
  const result = await page.evaluate(async () => {
    const start = document.querySelector<HTMLButtonElement>("#slice");
    const cancel = document.querySelector<HTMLButtonElement>("#cancel");
    if (!start || start.disabled || !cancel) throw new Error("Not ready");
    performance.clearMarks("engine");
    performance.clearMarks("preview");
    let longestMs = 0;
    let frames = 0;
    const begin = performance.now();
    let last = begin;
    const frame = () => {
      const now = performance.now();
      longestMs = Math.max(longestMs, now - last);
      last = now;
      frames++;
    };
    start.click();
    while (!cancel.disabled) {
      await new Promise(requestAnimationFrame);
      frame();
    }
    await new Promise(requestAnimationFrame);
    frame();
    const engine = performance.getEntriesByName("engine")[0];
    const preview = performance.getEntriesByName("preview")[0];
    const view = document.querySelector<ViewportView>("slicer-page viewport-view");
    return {
      elapsedMs: last - begin,
      frames,
      longestMs,
      engine: engine instanceof PerformanceMark ? engine.detail : null,
      outputBytes: preview instanceof PerformanceMark ? preview.detail : 0,
      previewMs: preview ? last - preview.startTime : null,
      linesBytes: view?.bodies.reduce((sum, body) => sum + body.geometry.points.byteLength, 0),
      progress: document.querySelector("progress")?.value,
      layers: document.querySelector<HTMLInputElement>("input[type=range]")?.valueAsNumber,
      previewNotice: view?.querySelector(".viewport-view-notice")?.textContent ?? null,
      status: document.querySelector("output")?.value,
    };
  });
  record("job", result);
  return result;
}

async function complete(page: Page, count: number) {
  const result = await measure(page);
  expect(result.outputBytes).toBeGreaterThan(0);
  expect(result.engine?.heapBytes).toBe(256 * 1024 * 1024);
  expect(result.linesBytes).toBeGreaterThan(0);
  await expect(page.locator("slicer-page canvas")).toBeVisible();
  if (fine) {
    // The preset name still says 0.20. Check actual deposited Z, not
    // the name or an inferred number of layers from the model height.
    const heights = await page.locator("slicer-page viewport-view").evaluate((view: ViewportView) => {
      const wall = view.bodies.find((body) => body.id === "path:outer");
      if (!wall) throw new Error("No outer wall");
      const zs = wall.geometry.points.filter((_, i) => i % 3 === 2);
      return [...new Set(zs.map((z) => Math.round(z * 100)))];
    });
    expect(heights.slice(0, 2)).toEqual([25, 35]);
    expect(heights).toHaveLength(count);
  }
  await expect(page.getByRole("slider", { name: "Last layer" })).toHaveValue(String(count));
  await expect(page.locator("a[download]")).toBeVisible();
  await expect.poll(() => page.workers().length).toBe(1);
}

for (const isolated of [false, true]) {
  test(`serial worker and retained editor, isolation=${isolated}`, async ({ page }) => {
    await open(page, isolated);
    await page.locator("#source").setInputFiles(box);
    await select(page);
    for (let run = 0; run < 3; run++) await complete(page, layers);
    await page.close();
    record("closed");
  });
}

test("the shorter single knurl yields a local preview", async ({ page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(knurls(1, 1));
  await select(page);
  await complete(page, fine ? 9 : 5);
});

test("large plate refuses locally and leaves the editor usable", async ({ page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(knurls(140));
  await select(page);
  const result = await measure(page);
  expect(result.progress).toBeGreaterThan(0);
  expect(result.outputBytes).toBe(0);
  await expect(page.locator("a[download]")).not.toHaveAttribute("href");
  await expect(page.locator("slicer-page viewport-view")).toHaveCount(0);
  await expect(page.locator("#slice")).toBeEnabled();
  await page.locator("#source").setInputFiles(box);
  await select(page);
  await complete(page, layers);
});

test("two plates from one file use separate workers and toolpaths", async ({ page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(stockOrcaTwoPlates());
  expect((await select(page)).plates).toBe(2);
  await complete(page, layers);
  await select(page, 2);
  await complete(page, fine ? 38 : 20);
});

test("denied growth of the engine's own memory discards output and permits a fresh attempt", async ({ page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(box);
  await select(page);
  await complete(page, layers);
  await refuseGrowth(page);
  await expect(page.locator("#slice")).toBeEnabled();
  await expect(page.locator("#cancel")).toBeDisabled();
  await expect(page.locator("a[download]")).not.toHaveAttribute("href");
  await expect(page.locator("slicer-page viewport-view")).toHaveCount(0);
  await complete(page, layers);
});

test("a silently terminated worker times out; the retained mesh slices again", async ({ page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(box);
  await select(page);
  await page.clock.install();
  const closed = page.waitForEvent("worker").then((worker) => worker.waitForEvent("close"));
  const interrupted = await page.evaluate(() => {
    const start = document.querySelector<HTMLButtonElement>("#slice");
    if (!start) throw new Error("Missing start button");
    // Kill the actual busy worker without pressing Cancel or sending an error.
    const Original = window.Worker;
    return new Promise<number>((resolve) => {
      window.Worker = class extends Original {
        constructor(url: URL | string, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
            if (typeof data !== "number" || data < 4) return;
            this.terminate();
            resolve(data);
          });
        }
      };
      start.click();
      window.Worker = Original;
    });
  });
  expect(interrupted).toBeLessThan(80);
  await closed;
  await expect(page.locator("#slice")).toBeDisabled();
  await page.clock.fastForward(60_001);
  await expect(page.locator("#slice")).toBeEnabled();
  await expect(page.locator("#cancel")).toBeDisabled();
  await expect(page.locator("a[download]")).not.toHaveAttribute("href");
  await expect(page.locator("slicer-page viewport-view")).toHaveCount(0);
  // Playwright's clock doesn't collect performance marks. Check recovery
  // without reporting this artificial deadline as elapsed time.
  await page.locator("#slice").click();
  await expect(page.getByRole("slider", { name: "Last layer" })).toHaveValue(String(layers), { timeout: 60_000 });
  await expect(page.locator("a[download]")).toBeVisible();
});

test("closing a busy tab stops its workers; a fresh tab starts empty", async ({ context, page }) => {
  await open(page);
  await page.locator("#source").setInputFiles(knurls(140));
  await select(page);
  const stopped = page.waitForEvent("worker").then((worker) => worker.waitForEvent("close"));
  await page.locator("#slice").click();
  await page.waitForFunction(() => (document.querySelector("progress")?.value ?? 0) >= 4);
  await expect(page.locator("#cancel")).toBeEnabled();
  await page.close();
  await stopped;
  record("closed mid-job");
  await context.setOffline(false);
  const fresh = await context.newPage();
  await open(fresh);
  expect(fresh.workers()).toHaveLength(0);
  await fresh.locator("#source").setInputFiles(box);
  await select(fresh);
  await complete(fresh, layers);
});
