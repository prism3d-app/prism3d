import { expect, test } from "@playwright/test";
import { openVisualFleet } from "./visual-fleet";
import { listPath } from "./workshop-fixture";

test.use({ viewport: { width: 390, height: 800 }, colorScheme: "dark" });

test("the visual fleet positions Group by like a warm visit even if Figtree arrives late", async ({ page }) => {
  const requested = page.waitForRequest(listPath);
  await page.route("**/*.woff2*", async (route) => {
    await requested;
    await route.fallback();
  });
  await openVisualFleet(page);

  // Both visits paint with Figtree; only the first can lay out the select before it loads.
  const group = page.getByRole("combobox", { name: "Group by" });
  await group.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const first = await group.screenshot();

  await page.evaluate(async () => {
    window.isolatedVisit.leave();
    await window.isolatedVisit.open();
  });
  const warm = await group.screenshot();
  expect(first.equals(warm)).toBe(true);
});
