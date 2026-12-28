import { expect, test } from "@playwright/test";
import { releaseManifest } from "./release-document";
import { setUpWorkshop, setupCode } from "./sign-in";
import { addSlotPrinter, openSlotDetails, slotPrinter } from "./workshop-spool";

test("a Workshop without Filament keeps printer slot details without calling Filament", async ({ page }) => {
  const filamentRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/filament" || pathname.startsWith("/filament/") || pathname.startsWith("/api/filament/")) {
      filamentRequests.push(pathname);
    }
  });

  await setUpWorkshop(page, setupCode());
  const { apps } = await releaseManifest(page);
  expect(apps.map(({ id }) => id)).toEqual(["printers", "help", "settings"]);
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "All printers", exact: true })).toHaveAttribute("href", "/");
  await expect(nav.getByRole("link")).toHaveCount(4);
  await expect(nav.getByRole("link", { name: "Print queue", exact: true, includeHidden: true })).toHaveCount(0);
  expect((await page.request.get("/printers/queue", { maxRedirects: 0 })).status()).toBe(404);
  await addSlotPrinter(page);
  await page.reload();

  const details = await openSlotDetails(page);
  await expect(details.getByLabel("Filament not installed", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: slotPrinter, exact: true })).toBeVisible();
  await expect(details.getByRole("link", { name: "Open spool →", exact: true })).toHaveCount(0);
  expect(filamentRequests).toEqual([]);
});
