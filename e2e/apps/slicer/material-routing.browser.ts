import { expect, type Page, test } from "@playwright/test";

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: true });

async function choose(page: Page) {
  await page.goto("/.isolated-ready");
  await page.setContent("<!doctype html><html lang='en'><body></body></html>");
  const host = await page.evaluateHandle(async () => {
    const path = "/slicer/profile-picker.ts";
    const fixture: typeof import("./profile-picker") = await import(path);
    return fixture.mount(false, true);
  });
  await button(page, "Use preferred · Example").click();
  await button(page, "Use printer profile").click();
  await expect(button(page, "Filament 2: PETG")).toBeEnabled();
  return host;
}

for (const [width, height] of [
  [1440, 900],
  [768, 1024],
] as const) {
  test(`material routes and occurrence assignments share one history at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const host = await choose(page);
    const state = () => host.evaluate((h) => h.materials());
    const dialog = page.getByRole("dialog");
    try {
      const routing = button(page, "Material routing");
      const tool = dialog.getByRole("combobox", { name: /Tool for filament 2/ });
      await routing.press("Enter");
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await tool.selectOption("0");
      await dialog.getByRole("combobox", { name: "Support interface" }).selectOption("1");
      await page.keyboard.press("Escape");
      await expect(routing).toBeFocused();
      expect((await state()).edits).toEqual({ materials: [0, 1], layerHeights: [] });
      await routing.click();
      await tool.selectOption("0");
      await dialog.getByRole("combobox", { name: "Support interface" }).selectOption("1");
      await page.screenshot({ path: info.outputPath(`routing-${width}.png`) });
      await dialog.getByRole("button", { name: "Done" }).click();
      expect((await state()).edits).toEqual({
        materials: [0, 0],
        layerHeights: [],
        supports: { body: null, contact: 1 },
      });
      await button(page, "Plates & parts").click();
      await button(page, "Assign filament to Collar 2").press("Enter");
      await button(page, /^Filament 2 · PETG/).press("Enter");
      expect((await state()).assignments).toEqual([undefined, 1]);
      await button(page, "Select Collar 2").click();
      await button(page, "Paint · Color").click();
      await expect(dialog.getByRole("button", { name: /^Filament 2 · PETG/ })).toHaveAttribute("aria-current", "true");
      await page.screenshot({ path: info.outputPath(`assign-${width}.png`) });
      await button(page, /^Filament 1 · PLA/).click();
      expect((await state()).assignments).toEqual([undefined, 0]);
      await button(page, "Undo").click();
      expect((await state()).assignments).toEqual([undefined, 1]);
    } finally {
      await host.evaluate((h) => h.close());
      await host.dispose();
    }
  });
}
