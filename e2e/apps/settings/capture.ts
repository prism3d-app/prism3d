import { expect, type Page } from "@playwright/test";

export function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

export async function fits(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(0);
}
