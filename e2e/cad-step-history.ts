import { expect, type Page } from "@playwright/test";

/** Exercise the actual keyboard path through the step menu, including its focus hand-off. */
export async function viewAfterStep(page: Page, name: string) {
  const steps = page.getByRole("complementary", { name: "Steps", exact: true });
  const trigger = steps.getByRole("button", { name: `Step actions for ${name}`, exact: true });
  await expect(trigger).toBeEnabled();
  await trigger.press("Enter");
  const menu = page.getByRole("menu", { name: "Step actions", exact: true });
  await expect(menu.getByRole("menuitem", { name: "Rename…", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "View after this step", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
}
