import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { test as base, expect, type Page } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { ViewportView } from "../../../../shared/web/src/viewport/surface";
import { stockOrcaModels } from "../../../slicer-orca-model";

function models() {
  const [stl, project] = stockOrcaModels();
  if (!stl || !project) throw new Error("Missing stock fixtures");
  return { stl, project };
}

export const { stl, project } = models();

export function translated(source: Buffer, shift = 30, withHook = false) {
  const parts = unzipSync(source);
  const path = "3D/3dmodel.model";
  const model = parts[path];
  if (!model) throw new Error("Missing core model");
  const item = `<item objectid="1" transform="1 0 0 0 1 0 0 0 1 ${shift} 0 0"/>`;
  parts[path] = strToU8(strFromU8(model).replace('<item objectid="1"/>', item));
  if (withHook) {
    parts["Metadata/project_settings.config"] = strToU8(JSON.stringify({ machine_start_gcode: "; blocked hook" }));
  }
  return {
    name: "Moved.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(zipSync(parts, { mtime: new Date(2000, 0) })),
  };
}

export const slice = (page: Page) => page.getByRole("button", { name: "Slice locally" });
export const status = (page: Page) => page.locator("output");
export const file = (page: Page) => page.getByLabel("Local model");
export const link = (page: Page) => page.getByRole("link", { name: "Download" });

export const test = base.extend({
  page: async ({ page, context, baseURL }, use) => {
    const unexpected: string[] = [];
    let loading = true;
    context.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() === "GET" && !request.postDataBuffer() && url.origin === baseURL) {
        // Chromium reports the in-memory worker script as a blob GET.
        if (url.protocol === "blob:") return;
        if (loading && !url.search && /^\/(?:assets\/index-[\w-]+\.(?:js|css))?$/.test(url.pathname)) return;
      }
      unexpected.push(`${request.method()} ${url.href}`);
    });
    page.on("websocket", (socket) => unexpected.push(socket.url()));
    page.on("console", (message) => {
      if (/Content Security Policy|connect-src/i.test(message.text())) unexpected.push(message.text());
    });
    await page.goto("/");
    await expect(status(page)).toHaveText("Choose a model");
    loading = false;
    await context.setOffline(true);
    await use(page);
    expect(unexpected).toEqual([]);
  },
});

// Read the actual worker reply independently of the preview and the download link.
async function captureResult(page: Page) {
  return page.evaluateHandle(() => {
    const result: { bytes: ArrayBuffer; progress: number[]; positions: number[] } = {
      bytes: new ArrayBuffer(0),
      progress: [],
      positions: [],
    };
    const Original = window.Worker;
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        window.Worker = Original;
        this.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
          if (data instanceof ArrayBuffer) result.bytes = data.slice(0);
          if (typeof data === "number") result.progress.push(data);
        });
      }

      override postMessage(value: unknown) {
        if (value instanceof Float32Array && value.length === 108) result.positions = Array.from(value);
        super.postMessage(value);
      }
    };
    return result;
  });
}

export async function checkSlice(page: Page, left: number) {
  const received = await captureResult(page);
  await slice(page).click();
  // Let the fixture's 60 s watchdog, not a shorter Playwright poll, decide
  // whether a worker running in the pinned amd64 browser timed out.
  await expect(status(page)).toHaveText("Local slice complete", { timeout: 61_000 });
  const reply = await received.evaluate(async ({ bytes, progress, positions }) => ({
    hash: [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))],
    progress,
    positions,
  }));
  await received.dispose();
  expect(reply.progress.some((value) => value >= 4 && value < 80)).toBe(true);
  const view = page.locator("viewport-view");
  await expect(view.locator("canvas")).toBeVisible();
  const slider = page.getByRole("slider", { name: "Layer" });
  await expect(slider).toHaveValue("15");
  const wall = await view.evaluate((element: ViewportView) => {
    const points = element.bodies.find((body) => body.id === "path:outer")?.geometry.points;
    if (!points) throw new Error("No deposited wall");
    const xs = points.filter((_, i) => i % 3 === 0);
    return [Math.min(...xs), Math.max(...xs)];
  });
  expect(wall[0]).toBeCloseTo(left + 0.21, 1);
  expect(wall[1]).toBeCloseTo(left + 9.79, 1);
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "Layer 1 of 15, Z 0.25 mm");
  const download = page.waitForEvent("download");
  await link(page).click();
  const bytes = await buffer(await (await download).createReadStream());
  expect([...createHash("sha256").update(bytes).digest()]).toEqual(reply.hash);
  const text = bytes.toString("utf8");
  expect(text).toContain("; generated by OrcaSlicer 2.5.5 ");
  expect(text).toContain("; printer_settings_id = Snapmaker U1 (0.4 nozzle)");
  expect(text).toContain("; print_settings_id = 0.20 Standard @Snapmaker U1 (0.4 nozzle)");
  expect(text).toContain('; filament_settings_id = "Generic PLA @U1 0.4 nozzle"');
  expect(text).toMatch(/^M190 S55\b/m);
  expect(text).toMatch(/^PRINT_END\b/m);
  return { bytes, positions: reply.positions };
}
