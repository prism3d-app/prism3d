import { expect, test } from "@playwright/test";

for (const [colorScheme, width, height] of [
  ["light", 1440, 900],
  ["dark", 768, 1024],
] as const) {
  test.describe(`Browser profiles at ${width}`, () => {
    test.use({ colorScheme, viewport: { width, height } });
    test("review and switch by keyboard without a native executor or automatic fallback", async ({ page }, info) => {
      await page.goto("/.isolated-ready");
      await page.setContent("<!doctype html><html lang='en'><body></body></html>");
      const host = await page.evaluateHandle(async () => {
        const path = "/slicer/profile-picker.ts";
        const fixture: typeof import("./profile-picker") = await import(path);
        return fixture.mount();
      });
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
        expect(await host.evaluate((value) => [...new Set(value.reads)])).toEqual(["one"]);
        await snapshot("setup");
      } finally {
        await host.evaluate((value) => value.close());
        await host.dispose();
      }
    });
  });
}
