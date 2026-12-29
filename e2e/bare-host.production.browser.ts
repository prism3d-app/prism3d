import { expect, test } from "@playwright/test";
import { expectQueuePlaceholder } from "./production-placeholder";
import { publishedUrl } from "./release-document";

test("the bare host loads Print queue without opening Projects or the upload publication", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.goto("/");
  const module = await publishedUrl(page, "@prism3d/production/page");
  const uploads = await publishedUrl(page, "@prism3d/production/uploads");
  expect(requests).not.toContain(new URL(module, page.url()).pathname);
  await expect(page.getByRole("button", { name: "Show production-uploads" })).toBeVisible();
  await page.getByRole("button", { name: "Show production-page" }).click();
  const queue = await expectQueuePlaceholder(page);
  await expect(queue.locator("button, a, input")).toHaveCount(0);
  await expect(page.getByRole("navigation")).toHaveCount(0);
  expect(requests).toContain(new URL(module, page.url()).pathname);
  expect(requests).not.toContain(new URL(uploads, page.url()).pathname);
  expect(requests.filter((path) => path.startsWith("/api/") || /\/elements\/(?!production-)/.test(path))).toEqual([]);
});
