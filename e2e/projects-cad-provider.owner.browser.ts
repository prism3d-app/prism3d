import { expect } from "@playwright/test";
import { verifyCadProviders } from "./cad-provider";
import { test } from "./owner-session";

test("standalone Workspace uses the same scoped Host provider and CAD turn routes without invoices", async ({
  page,
  browser,
  baseURL,
}, info) => {
  await verifyCadProviders(page, browser, baseURL);
  await expect(page.getByRole("link", { name: "Filament", exact: true })).toHaveCount(0);
  const providers = page.getByRole("region", { name: "AI providers" });
  await expect(providers.getByRole("button", { name: "Add a provider" })).toBeVisible();
  expect((await page.request.get("/api/ai/models/invoice", { maxRedirects: 0 })).status()).toBe(404);
  expect((await page.request.post("/api/ai/invoices/read", { maxRedirects: 0 })).status()).toBe(404);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(providers.getByRole("button", { name: "Add a provider" })).toBeVisible();
    const card = await providers.boundingBox();
    if (!card) throw new Error("The provider settings card is not laid out");
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.x + card.width).toBeLessThanOrEqual(width);
    await info.attach(`Workspace provider settings at ${width}px`, {
      body: await providers.screenshot(),
      contentType: "image/png",
    });
  }
});
