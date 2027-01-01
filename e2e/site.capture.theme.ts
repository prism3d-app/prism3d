import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";

export async function captureDesktopThemes(
  page: Page,
  target: Locator,
  output: string,
  screen: string,
  style?: string,
) {
  await expect(target).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", colorScheme);
    await target.screenshot({
      path: join(output, `${screen}-desk-${colorScheme}.png`),
      animations: "disabled",
      ...(style ? { style } : {}),
    });
  }
}
