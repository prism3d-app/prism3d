import { expect, type Page, test } from "@playwright/test";

async function mount(page: Page, foreign = false) {
  await page.goto("/.isolated-ready");
  await page.setContent("<!doctype html><html lang='en'><body></body></html>");
  return page.evaluateHandle(async (foreign) => {
    const path = "/slicer/profile-picker.ts";
    const fixture: typeof import("./profile-picker") = await import(path);
    return fixture.mount(foreign);
  }, foreign);
}

function importScenario(width: number) {
  test("inspect an imported fixed width, local exceptions and an incompatible seam before applying", async ({
    page,
  }, info) => {
    const host = await mount(page, true);
    const dialog = page.getByRole("dialog", { name: "Settings from Example.3mf" });
    try {
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByText("0.42 mm", { exact: true })).toBeVisible();
      await expect(dialog.getByText(/No equivalent at this scope/)).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Review Other" })).toBeVisible();
      expect(await host.evaluate((h) => h.reads)).toEqual([]);
      await page.screenshot({ path: info.outputPath(`import-${width}.png`) });
      await page.keyboard.press("Escape");
      expect(await host.evaluate((h) => h.identity())).toBeNull();
      await page.getByRole("button", { name: "Use preferred · Example" }).press("Enter");
      await dialog.getByRole("button", { name: "Keep Example" }).press("Enter");
      await expect(page.getByRole("button", { name: "Global process profile: Balanced" })).toBeEnabled();
      expect(await host.evaluate((h) => h.scopes())).toEqual({
        global: { walls: 3, outer: 0.42 },
        plate: { walls: 5 },
        local: { i0: { walls: 4 } },
      });
    } finally {
      await host.evaluate((value) => value.close());
      await host.dispose();
    }
  });
}

for (const [colorScheme, width, height] of [
  ["light", 1440, 900],
  ["dark", 768, 1024],
] as const) {
  test.describe(`Browser profiles at ${width}`, () => {
    test.use({ colorScheme, viewport: { width, height } });
    importScenario(width);
    test("review and switch by keyboard without a native executor or automatic fallback", async ({ page }, info) => {
      const host = await mount(page);
      const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
      const dialog = page.getByRole("dialog");
      const choose = (name: RegExp) => dialog.getByRole("button", { name }).press("Enter");
      const snapshot = (key: string) => page.screenshot({ path: info.outputPath(`${key}-${width}.png`) });
      try {
        const preferred = button("Use preferred · Example");
        await preferred.press("Enter");
        await expect(dialog).toBeInViewport({ ratio: 1 });
        expect(await host.evaluate((value) => value.reads)).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(preferred).toBeFocused();
        expect(await host.evaluate((value) => value.identity())).toBeNull();
        await preferred.press("Enter");
        await button("Use printer profile").press("Enter");
        await expect(button("Filament 1: PLA")).toBeEnabled();
        expect(await host.evaluate((value) => value.identity() === value.stock)).toBe(true);
        await button("Review print settings").press("Enter");
        await button("Wall loops").press("Enter");
        await dialog.getByRole("spinbutton").fill("3");
        await button("Apply").press("Enter");
        await expect(button("Reset Wall loops")).toBeVisible();
        await button("Save as…").press("Enter");
        const name = dialog.getByRole("textbox", { name: "Profile name" });
        await expect(name).toBeFocused();
        await name.fill("Three walls");
        await snapshot("personal");
        await button("Save profile").press("Enter");
        await expect(dialog).toBeHidden();
        const process = button("Global process profile: Balanced");
        await process.press("Enter");
        await expect(button("Three walls")).toBeVisible();
        await choose(/^Fine/);
        await expect(button("Keep edits")).toBeInViewport({ ratio: 1 });
        await snapshot("switch");
        await button("Keep edits").press("Enter");
        await expect(button("Global process profile: Fine")).toBeVisible();
        expect(await host.evaluate((value) => value.identity() === value.fine)).toBe(true);
        await expect(button("Wall loops")).toHaveAccessibleDescription("3 Global");
        await button("Undo").press("Enter");
        await expect(process).toBeVisible();
        await expect(button("Slice")).toHaveCount(0);
        await expect(button("Slice on this device")).toBeEnabled();
        expect(await host.evaluate((value) => [...new Set(value.reads)])).toEqual(["one"]);
        await snapshot("setup");
      } finally {
        await host.evaluate((value) => value.close());
        await host.dispose();
      }
    });
    test("cancel first use and retry offline without losing keyboard focus or uploading", async ({ page }, info) => {
      const uploads: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET") uploads.push(request.url());
      });
      const host = await mount(page);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      try {
        await button("Use preferred · Example").press("Enter");
        await button("Use printer profile").press("Enter");
        const start = button("Slice on this device");
        await expect(start).toBeEnabled();
        await host.evaluate((value) => value.setLoad("pending"));
        await start.press("Enter");
        await expect(button("Cancel")).toBeFocused();
        await expect(page.getByText("Loading browser engine…")).toBeInViewport({ ratio: 1 });
        await expect.poll(() => host.evaluate((value) => value.reads.length)).toBe(2);
        await page.screenshot({ path: info.outputPath(`loading-${width}.png`) });
        await button("Cancel").press("Enter");
        await expect.poll(() => host.evaluate((value) => value.cancelled())).toBe(true);
        const retry = button("Retry on this device");
        await expect(retry).toBeFocused();
        await host.evaluate((value) => value.setLoad("offline"));
        await retry.press("Enter");
        await expect(page.locator('[data-error="unavailable"]')).toContainText("offline");
        await expect(retry).toBeInViewport({ ratio: 1 });
        expect(await host.evaluate((value) => value.identity() === value.stock)).toBe(true);
        expect(await host.evaluate((value) => value.reads)).toEqual(["one", "one", "one"]);
        expect(uploads).toEqual([]);
      } finally {
        await host.evaluate((value) => value.close());
        await host.dispose();
      }
    });
  });
}
