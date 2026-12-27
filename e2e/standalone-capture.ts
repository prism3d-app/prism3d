import { expect, type Page } from "@playwright/test";
import { samePage } from "./same-page";

// These releases have no recorder mount yet (#478). An Admin bookmark must
// fall back to General without using an API probe to discover that fact.
export async function unmountedCapture(page: Page, owner: "Printers" | "Filament", prefix = "") {
  const api = `${prefix}/api/settings/capture`;
  const probes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === api || path.startsWith(`${api}/`)) probes.push(path);
  });
  const bookmark = `${prefix}/settings?category=capture`;
  await page.goto(bookmark);
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  const general = categories.getByRole("link", { name: "General" });
  await expect(general).toHaveAttribute("aria-current", "page");
  await expect(categories.getByRole("link", { name: "Capture" })).toHaveCount(0);
  const installed = categories.getByRole("link", { name: owner });
  const same = samePage(page);
  await installed.press("Enter");
  await expect(page).toHaveURL(`${prefix}/settings?category=${owner.toLowerCase()}`);
  await expect(installed).toHaveAttribute("aria-current", "page");
  const control =
    owner === "Printers"
      ? page.getByRole("combobox", { name: "Record a print at" })
      : page.getByRole("button", { name: "Register a client" });
  await expect(control).toBeEnabled();
  await page.goBack();
  await expect(page).toHaveURL(bookmark);
  await expect(general).toHaveAttribute("aria-current", "page");
  same();
  expect(probes).toEqual([]);
  expect((await page.request.get(api, { maxRedirects: 0 })).status()).toBe(404);
}
