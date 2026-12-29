import { expect, type Page } from "@playwright/test";

export const printQueuePath = "/printers/queue";
export const printUploadsPath = "/printers/queue/uploads";

export async function expectQueuePlaceholder(page: Page) {
  const queue = page.locator("production-page");
  await expect(queue.getByRole("heading", { name: "Print queue", exact: true, level: 1 })).toBeVisible();
  await expect(queue.getByRole("heading", { level: 2 }).first()).toBeVisible();
  return queue;
}

export const openPrintUploads = (page: Page) =>
  page.getByRole("main").getByRole("link", { name: /^Open Print uploads$/i });

export async function expectPrintQueue(page: Page) {
  const queue = await expectQueuePlaceholder(page);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Your print uploads", exact: true, level: 2 })).toBeVisible();
  await expect(openPrintUploads(page)).toHaveAttribute("href", printUploadsPath);
  await expect(main.getByRole("link")).toHaveCount(1);
  await expect(main.locator("button, input")).toHaveCount(0);
  return queue;
}
