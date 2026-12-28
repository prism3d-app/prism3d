import { expect, type Page } from "@playwright/test";

export async function expectPrintQueue(page: Page) {
  const queue = page.locator("production-page");
  await expect(queue.getByRole("heading", { name: "Print queue", exact: true, level: 1 })).toBeVisible();
  await expect(queue.getByRole("heading", { level: 2 })).toBeVisible();
  await expect(queue.locator("button, a, input")).toHaveCount(0);
  return queue;
}
